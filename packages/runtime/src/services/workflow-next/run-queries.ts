/**
 * workflow-next 拉取查询：session.workflowNextList 的 runtime service handler（G5-4 renderer
 * store 消费）。
 *
 * 读面分工（redesign §3.1 拉为主、ADR-0097 缓存优先磁盘兜底）：
 * - list：投影每次 listViews 先列磁盘 runId 并按 run log size 水位冷读收敛（推送帧增量作加速），
 *   拉取是重连/首开/失效帧/推送丢失后的「拉为主」收敛通道。恒成功单臂——单 run 损坏由投影
 *   侧 warn 跳过、按缺席或旧内存态呈现，列表查询不因单 run 失败失败。
 */
import type { WorkflowNextListReply } from '@taiji/shared'
import type { WorkflowNextProjection } from './run-projection.js'

/** 查询装配依赖。 */
export interface WorkflowNextQueriesDeps { // oe-exempt:20261222:framework:查询装配依赖端口（组合根注入面，单实现常态）
  projection: WorkflowNextProjection
}

export class WorkflowNextQueries {
  private readonly projection: WorkflowNextProjection

  constructor(deps: WorkflowNextQueriesDeps) {
    this.projection = deps.projection
  }

  /**
   * session.workflowNextList：该会话全部 next 域 run 的派生视图（恒成功单臂——单 run
   * 损坏由投影侧 warn 跳过、按缺席呈现，列表查询不因单 run 失败失败）。
   */
  list(sessionId: string): WorkflowNextListReply {
    return { sessionId, runs: this.projection.listViews(sessionId) }
  }
}
