/**
 * workflow-next 推送 ingestion（B5/G5-3）：extension → runtime 的 run 事件推送消费挂点
 * （rollout plan §B5 冻结裁决②「运行期推送走真实现」）。
 *
 * 通道形态（与 G5-1 约定的同族载荷）：SubagentLogReport 同族 marker 帧（select 通道，
 * title = SUBAGENT_LOG_MARKER），`domain = 'workflow-next'` 判别、fileKey = runId、
 * events = 刚提交的事件批次（{seq, ts, type, ...载荷} wire 形状）。帧所有权判据 = domain：
 * 命中即整帧归本模块（合法性与逐事件校验失败只 warn 丢弃，**不落回旧域 fold**——旧域
 * 投影对 next 事件流的解析是跨域污染）；domain 未命中返回 false（旧 run/record 域帧照旧
 * 走 log-report-router 原路）。
 *
 * 消费动作（每事件两步）：① projection.applyEvent（seq 缺口 → 冷读补齐，run-projection
 * 策略）；② bus 发布 'workflowNext:event' 增量帧 { sessionId, runId, seq, event }（TOPIC_TABLE
 * 登记 stream——断连重连经回放补见；renderer 帧只作失效提示，重取走拉取 RPC，C-data-04）。
 *
 * wire 对齐状态（tolerated 未接线）：runtime event-adapter 的 isSubagentLogReport 现只放行
 * domain 'run'|'record'，domain='workflow-next' 的帧在其前置检查处被丢弃（warn 留痕）——
 * 放行该 domain（或 G5-1 改走独立 marker title）的对齐行归批次收口/G5-1 联动（infra/pi
 * 不在本组写面）。本分支为 router 侧就绪面：marker 未到时不触发，误触发面为零。
 *
 * 装配：组合根 flag 分支调 setWorkflowNextServices（投影 + 查询 + 控制 + bus 发布窄口
 * 一体登记）；flag 关 = 不登记，routeWorkflowNextReport 对命中帧 warn 丢弃（flag 错配
 * fail-visible，不落入旧域）。测试经 setter 注入/清理（与 log-report-router sink 同范式）。
 */
import type { ServerMessage } from '@taiji/shared'
import { WORKFLOW_EVENT_TYPES, isWorkflowRunId, type WorkflowRunEvent } from '@zhushanwen/subagent-core/workflow'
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
 * 推送帧路由（log-report-router ingestion 分支调用）。返回 true = 本帧已消费（router 据此
 * 短路，不再落入旧域 sink）；false = 非 workflow-next 域（旧域帧照旧原路）。
 */
export function routeWorkflowNextReport(sessionId: string, report: unknown): boolean {
  if (!isReportRecord(report) || report.domain !== WORKFLOW_NEXT_LOG_DOMAIN) return false
  const runId = report.fileKey
  if (typeof runId !== 'string' || !isWorkflowRunId(runId)) {
    // 非法 runId（含 wf2- 旧格式）：整帧丢弃 + warn（裁决④：旧格式不入新域任何通道）。
    console.warn(`[workflow-next-ingestion] frame dropped: invalid fileKey ${JSON.stringify(runId)} (session=${sessionId})`)
    return true
  }
  if (services === null) {
    // flag 关 / 装配缺席：帧无消费方（旧域 fold 对 next 事件流是跨域污染，不落回）。
    // warn 留痕 fail-visible；写侧按未确认折叠，事件不丢——装配后的冷读/拉取从磁盘收敛。
    console.warn(`[workflow-next-ingestion] frame dropped: domain services not assembled (engine flag off?) (session=${sessionId} run=${runId})`)
    return true
  }
  const events = report.events
  if (!Array.isArray(events)) {
    console.warn(`[workflow-next-ingestion] frame dropped: events is not an array (session=${sessionId} run=${runId})`)
    return true
  }
  for (const event of events) {
    if (!isWorkflowRunEventShape(event)) {
      console.warn(`[workflow-next-ingestion] event dropped: malformed envelope (session=${sessionId} run=${runId})`)
      continue
    }
    const typed = event as unknown as WorkflowRunEvent
    // 深层载荷形状由投影 applyEvent 的不变量校验兜底（违反 → 内存态作废 + 冷读收敛）。
    services.projection.applyEvent(sessionId, runId, typed)
    services.publish(sessionId, {
      type: 'workflowNext:event',
      payload: { sessionId, runId, seq: typed.seq, event: typed },
    })
  }
  return true
}

// ── 帧形状守卫（信任边界：marker 载荷来自 select 通道 JSON，逐事件信封前置检查）──────

function isReportRecord(report: unknown): report is Record<string, unknown> {
  return typeof report === 'object' && report !== null && !Array.isArray(report)
}

/**
 * 事件信封前置检查：type ∈ 7 类词表（barrel WORKFLOW_EVENT_TYPES 单源）、seq 正安全整数、
 * ts 有限数值。深层载荷不做逐类校验——投影 applyEvent 的不变量校验（I2/I5/I6/I7）是
 * 唯一权威，重复一份校验只会漂移。
 */
function isWorkflowRunEventShape(event: unknown): event is Record<string, unknown> {
  if (!isReportRecord(event)) return false
  if (typeof event.type !== 'string' || !(WORKFLOW_EVENT_TYPES as readonly string[]).includes(event.type)) return false
  if (typeof event.seq !== 'number' || !Number.isSafeInteger(event.seq) || event.seq < 1) return false
  if (typeof event.ts !== 'number' || !Number.isFinite(event.ts)) return false
  return true
}
