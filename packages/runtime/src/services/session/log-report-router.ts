/**
 * log-report-router — 运行日志事件推送的 runtime 侧路由单例（event-push-channel）。
 *
 * 设计权威源：.tmp/tech-design/event-push-channel.md §3.2/§3.3。pi 进程内
 * subagent-workflow 壳层经既有 select 通道推送运行日志事件报告（title =
 * SUBAGENT_LOG_MARKER，单帧覆盖一个文件），event-adapter marker 路由分支
 * 解析后经本路由送达该 session 的事件派生视图（SessionEventProjection 推送喂入
 * 入口——recordTailer/runTailer watch 族退役后的实时路径唯一喂入源）。
 *
 * 形态先例 = module 级单例（event-adapter 写、services 域消费）：
 * 路由不依赖载荷自报 sessionId（连接归属——adapter 以帧所在 pi 连接的 sessionId
 * 路由），消费方 = SessionRecords（构造期注册 sink，applyLogReport 委托到
 * per-session 派生视图）与 workflow-next ingestion（domain='workflow-next'）。
 *
 * 无 sink / 消费失败 → routeLogReport 返回 false（event-adapter 不回成功 ACK）。
 * 旧 run/record 域 false 时不发回包（写侧 D5 折叠，冷读兜底收敛）；workflow-next 域
 * false 时由 event-adapter 发 LOG_REPORT_NACK（非成功 JSON 回包）让 publisher 立即收终。
 */

import type { SubagentLogReport } from '@zhushanwen/extension-protocol'
import {
  WORKFLOW_NEXT_LOG_DOMAIN,
  routeWorkflowNextReport,
} from '../workflow-next/event-ingestion.js'

/**
 * select 通道非成功回包（NACK）：与 LOG_REPORT_ACK（'{"ack":true}'）同为合法 JSON 字符串
 * 但非 ACK 值——pi select 以 value 立即 resolve，`callMarkerRpc` 返回 `{ ok: true, value }`
 * 且 `isLogReportAck` 判 false，publisher 立即按未确认折叠而不必等 select 超时窗（2s）。
 */
export const LOG_REPORT_NACK = '{"ack":false}' as const

export interface RunLogReportSink { // oe-exempt:20261003:framework:消费方注册的 sink 端口契约（SessionRecords 实现，路由与派生视图解耦的依赖倒置缝）
  /**
   * 报告送达：按 sessionId 路由到该会话的事件派生视图。同步应用（fold + 缺口补读
   * 均为同步文件读）——返回 true = 已应用（adapter 据此回 ack，生效回执语义 D7）；
   * false = 无消费方/派生视图未就绪（不 ack，写侧按失败折叠）。
   */
  applyLogReport(sessionId: string, report: SubagentLogReport): boolean
}

let sink: RunLogReportSink | null = null

/** 消费方注册（SessionRecords 构造期调用；传 null 注销——测试 teardown 面）。 */
export function setLogReportSink(next: RunLogReportSink | null): void {
  sink = next
}

/**
 * 报告路由：marker 帧到达后由 event-adapter 调用。返回 true = 已应用（adapter 回
 * LOG_REPORT_ACK）；false = 未应用（adapter 对 workflow-next 域回 LOG_REPORT_NACK，
 * 旧域不发回包；marker 帧恒不进翻译/广播）。
 */
export function routeLogReport(sessionId: string, report: SubagentLogReport): boolean {
  // workflow-next 域帧（帧所有权判据 = domain）：整帧归新域 ingestion 且绝不落回旧域
  // sink（即使未应用返回 false 也不下沉——跨域污染防线）。
  if (report.domain === WORKFLOW_NEXT_LOG_DOMAIN) return routeWorkflowNextReport(sessionId, report)
  if (sink === null) return false
  return sink.applyLogReport(sessionId, report)
}
