/**
 * workflow-next 推送 ingestion（B5/G5-3）：extension → runtime 的 run 事件推送消费挂点。
 *
 * 通道形态：SubagentLogReport marker 帧（select 通道，title = SUBAGENT_LOG_MARKER），
 * `domain = 'workflow-next'` 判别、fileKey = runId、events = 刚提交的事件批次。
 * wire 前置已放行：extension-protocol `isSubagentLogReport` 的 domain 词表已含
 * `'workflow-next'`。帧所有权判据 = domain：凡 `domain === 'workflow-next'` 的帧恒归本域
 * （log-report-router 对命中域不再落回旧域 sink——跨域污染防线）；未命中 domain 时
 * `routeWorkflowNextReport` 返回 false。
 *
 * 消费动作（每事件两步）：① projection.applyEvent（seq 缺口 → 冷读补齐）；② 仅对已被投影
 * 覆盖/应用的事件经 bus 发布轻量 'workflowNext:event' 失效提示帧（payload 仅 sessionId/runId/seq，
 * 不携带完整事件体以省 streamRing 字节预算；renderer 帧作失效提示重拉 workflowNextList，runtime
 * listViews 另有磁盘目录 diff 冷读兜底——ADR-0097 拉为主）。
 *
 * ACK 语义（生效回执 D7：ACK = 已应用或确认幂等覆盖，不谎报送达）：
 * - 返回 true（log-report-router 与 event-adapter 据此回 `LOG_REPORT_ACK`）当且仅当：
 *   domain 命中 + runId 合法 + services 已装配 + events 为数组 + 每个事件信封合法且
 *   projection.applyEvent 返回 true（增量应用成功 / seq 重复已覆盖 / 冷读后已覆盖）。
 * - 任一不满足（含 services 未装配、坏 runId、非数组 events、畸形信封、未覆盖帧）返回
 *   false：不回成功 ACK。router 对 workflow-next 域的 false 不会落回旧域 sink；adapter 对
 *   workflow-next 域的 false 回非成功 `LOG_REPORT_NACK` 让 publisher 立即感知未应用
 *   （publisher 按设计不重推、弃缓冲，后续由消费方拉列表磁盘 diff 冷读收敛）。
 */
import type { ServerMessage } from '@taiji/shared'
import { WORKFLOW_EVENT_TYPES, isWorkflowRunId, type WorkflowRunEvent } from '@zhushanwen/subagent-core/workflow'

import { logger } from '../../infra/logger.js'
import type { WorkflowNextProjection } from './run-projection.js'
import type { WorkflowNextQueries } from './run-queries.js'
import type { WorkflowNextControl } from './control.js'

/** workflow-next 域 marker 判别值（与 G5-1 SubagentLogReport 同族载荷的 domain 约定）。 */
export const WORKFLOW_NEXT_LOG_DOMAIN = 'workflow-next'

/** workflow-next 域装配单例（投影 + 查询 + 控制 + bus 发布窄口；组合根 set / 销毁 clear）。 */
export interface WorkflowNextServices { // oe-exempt:20261222:framework:域装配单例形状（组合根登记面，单实现常态）
  projection: WorkflowNextProjection
  queries: WorkflowNextQueries
  control: WorkflowNextControl
  /** session 级帧发布窄口（IMessageBus.publish 形态；session 级 push 唯一出口）。 */
  publish(sessionId: string, message: ServerMessage): void
}

let services: WorkflowNextServices | null = null

/** 组合根装配登记（flag 分支调用；传 null 注销——测试 teardown / 旧引擎切回面）。 */
export function setWorkflowNextServices(next: WorkflowNextServices | null): void {
  services = next
}

/** 装配读取（transport 收口接线路径 + 本模块消费；未装配 = null）。 */
export function getWorkflowNextServices(): WorkflowNextServices | null {
  return services
}

/**
 * 推送帧路由（log-report-router 在 `domain === 'workflow-next'` 时调用，返回值直接作 applied）。
 * 返回 true 仅当全部事件已应用/已覆盖（可回 LOG_REPORT_ACK）；其余情况（含本域丢弃与
 * 非本域）均返回 false。
 */
export function routeWorkflowNextReport(sessionId: string, report: unknown): boolean {
  if (!isReportRecord(report) || report.domain !== WORKFLOW_NEXT_LOG_DOMAIN) return false
  const runId = report.fileKey
  if (typeof runId !== 'string' || !isWorkflowRunId(runId)) {
    // 非法 runId（含 wf2- 旧格式）：整帧丢弃 + warn（裁决④：旧格式不入新域任何通道），不 ACK。
    logger.warn('[workflow-next-ingestion] frame not acked: invalid fileKey', { sessionId, fileKey: runId })
    return false
  }
  if (services === null) {
    // 装配缺席：帧无消费方（不落回旧域 fold），不 ACK（NACK 通知 publisher 未送达）。
    logger.warn('[workflow-next-ingestion] frame not acked: workflow-next services not assembled', { sessionId, runId })
    return false
  }
  const events = report.events
  if (!Array.isArray(events)) {
    logger.warn('[workflow-next-ingestion] frame not acked: events is not an array', { sessionId, runId })
    return false
  }
  let allApplied = true
  for (const event of events) {
    if (!isWorkflowRunEventShape(event)) {
      logger.warn('[workflow-next-ingestion] event not applied: malformed envelope', { sessionId, runId })
      allApplied = false
      continue
    }
    const typed = event as unknown as WorkflowRunEvent
    // 深层载荷形状由投影 applyEvent 的不变量校验兜底（违反 → 内存态作废 + 返回 false）。
    const applied = services.projection.applyEvent(sessionId, runId, typed)
    if (!applied) {
      allApplied = false
      continue
    }
    // 轻量失效提示帧（renderer 只按 sessionId/runId 重拉列表）：不携带完整事件体，避免大
    // scriptSource/result 白占 message-bus streamRing 16MB 字节预算。
    services.publish(sessionId, {
      type: 'workflowNext:event',
      payload: { sessionId, runId, seq: typed.seq },
    })
  }
  return allApplied
}

// ── 帧形状守卫（信任边界：marker 载荷来自 select 通道 JSON，逐事件信封前置检查）──────

function isReportRecord(report: unknown): report is Record<string, unknown> {
  return typeof report === 'object' && report !== null && !Array.isArray(report)
}

/**
 * 事件信封前置检查：type ∈ 8 类词表（barrel WORKFLOW_EVENT_TYPES）、seq 正安全整数、
 * ts 有限数值。深层载荷由投影 applyEvent 的不变量校验兜底，不重复抄校验规则。
 */
function isWorkflowRunEventShape(event: unknown): event is Record<string, unknown> {
  if (!isReportRecord(event)) return false
  if (typeof event.type !== 'string' || !(WORKFLOW_EVENT_TYPES as readonly string[]).includes(event.type)) return false
  if (typeof event.seq !== 'number' || !Number.isSafeInteger(event.seq) || event.seq < 1) return false
  if (typeof event.ts !== 'number' || !Number.isFinite(event.ts)) return false
  return true
}
