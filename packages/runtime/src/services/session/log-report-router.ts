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
 * per-session 派生视图）。
 *
 * 无 sink（SessionRecords 未注册 / 测试窄环境）→ applyReport 返回 false：adapter
 * 不回 ack（写侧按 D5 首败 warn + 缓冲丢弃），事件不丢——派生视图创建时 attach()
 * 全量冷读从磁盘收敛。
 */

import type { SubagentLogReport } from '@zhushanwen/extension-protocol'
// workflow-next 域 ingestion 分支（B5/G5-3）：domain='workflow-next' 的同族 marker 帧在本
// 函数入口短路（帧所有权判据 = domain），旧 run/record 域帧照旧原路。wire 对齐状态（
// event-adapter 前置放行）见 event-ingestion.ts 头注释——marker 未到时本分支不触发。
import { routeWorkflowNextReport } from '../workflow-next/event-ingestion.js'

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
 * 报告路由：marker 帧到达后由 event-adapter 调用。返回 true = 已送达消费方并同步
 * 应用（adapter 回 ack）；false = 无消费方（adapter 不 ack，帧仍按已消费处理——
 * marker 帧恒不进翻译/广播）。
 */
export function routeLogReport(sessionId: string, report: SubagentLogReport): boolean {
  // workflow-next 域帧（B5/G5-3）：命中即整帧归新域 ingestion（不落入旧域 sink——跨域污染
  // 防线）；非本域帧返回 false 照旧下沉。
  if (routeWorkflowNextReport(sessionId, report)) return true
  if (sink === null) return false
  return sink.applyLogReport(sessionId, report)
}
