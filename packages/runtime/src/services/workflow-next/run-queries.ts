/**
 * workflow-next 拉取查询（B5/G5-3）：两条 RPC 的 runtime service handler
 * （session.workflowNextList / session.workflowNextEvents；G5-4 renderer store 消费）。
 *
 * 读面分工（redesign §3.1 拉为主、ADR-0097 缓存优先磁盘兜底）：
 * - list：投影每次 listViews 先列磁盘 runId 做目录 diff 补缺冷读（推送帧增量作加速），
 *   拉取是重连/首开/失效帧/推送丢失后的「拉为主」收敛通道。
 * - events：run log 磁盘真相原样回（readRunLogEvents 全量事件流，无截断——D10/I9）；
 *   保留给需要全量事件流重放与详情精确事实的消费方（现行 renderer 帧失效后重拉 list）。
 *
 * 错误形态（同族先例 = workflow-run-events-reader 的两通道二分）：
 * - 结构化领域回执（reply 正常携带 error 臂，不走 error envelope）：invalid_params
 *  （runId 非法形态，含 wf2- 旧格式——isWorkflowRunId 白名单拒入，裁决④）/ not_found
 *  （run log 不在场）/ corrupt_run_log（事件流完整性校验失败）。
 * - RPC 通道错误（throw → server 中央 catch → error envelope）：非常规文件 / IO 暂时性
 *   失败（renderer 据此给重试形态）。
 *
 * fs 直读沿用 workflow-run-events-reader 基线形态（C-comm-03 登记过的基线债）；真实
 * 路径构造只走 barrel workflowRunLogPath / isWorkflowRunId（禁手拼，路径穿越防线单点）。
 * IO 经缝注入（与 run-projection 同款），测试免真文件系统。
 */
import { getDataDir } from '@taiji/shared/paths'
import type { WorkflowEvent } from '@taiji/shared/workflow-next'
import type { WorkflowNextEventsReply, WorkflowNextListReply } from '@taiji/shared'
import {
  isWorkflowRunId,
  readRunLogEvents,
  RunLogStoreError,
  workflowRunLogPath,
  type WorkflowRunEvent,
} from '@zhushanwen/subagent-core/workflow'
import type { WorkflowNextProjection } from './run-projection.js'

/** 查询装配依赖（IO 缺省 = barrel 直读；测试注入内存替身）。 */
export interface WorkflowNextQueriesDeps { // oe-exempt:20261222:framework:查询装配依赖端口（组合根注入面，单实现常态）
  projection: WorkflowNextProjection
  /** session 存储树数据根（缺省 = core 存储基座 env 解析）。 */
  dataDir?: string
  /** 事件流冷读缝（缺省 = barrel readRunLogEvents）。 */
  readEvents?(sessionId: string, runId: string): readonly WorkflowRunEvent[]
}

export class WorkflowNextQueries {
  private readonly projection: WorkflowNextProjection
  private readonly dataDir?: string
  private readonly readEvents: (sessionId: string, runId: string) => readonly WorkflowRunEvent[]

  constructor(deps: WorkflowNextQueriesDeps) {
    this.projection = deps.projection
    this.dataDir = deps.dataDir ?? getDataDir()
    this.readEvents =
      deps.readEvents ??
      ((sessionId, runId) => readRunLogEvents(workflowRunLogPath(sessionId, runId, this.dataDir)))
  }

  /**
   * session.workflowNextList：该会话全部 next 域 run 的派生视图（恒成功单臂——单 run
   * 损坏由投影侧 warn 跳过、按缺席呈现，列表查询不因单 run 失败失败）。
   */
  list(sessionId: string): WorkflowNextListReply {
    return { sessionId, runs: this.projection.listViews(sessionId) }
  }

  /**
   * session.workflowNextEvents：单 run 事件流原样回。runId 白名单前置（路径穿越防线
   * 单点在 barrel workflowRunLogPath，此处先拒非法形态给结构化 invalid_params）。
   */
  events(sessionId: string, runId: string): WorkflowNextEventsReply {
    if (!isWorkflowRunId(runId)) {
      return {
        sessionId,
        runId,
        error: {
          code: 'invalid_params',
          message: `invalid workflow runId ${JSON.stringify(runId)}: expected wf-<uuid v4> (legacy wf2- ids are not part of the workflow-next domain); Recovery: obtain the runId from a session.workflowNextList reply or a run.created event`,
        },
      }
    }
    let events: readonly WorkflowRunEvent[]
    try {
      events = this.readEvents(sessionId, runId)
    } catch (err) {
      if (err instanceof RunLogStoreError) {
        if (err.kind === 'missing') {
          return {
            sessionId,
            runId,
            error: {
              code: 'not_found',
              message: `workflow run log not found for ${runId} (session ${sessionId}); Recovery: refresh the run list via session.workflowNextList and retry with a live runId`,
            },
          }
        }
        if (err.kind === 'not_regular_file' || err.kind === 'io_unusable') {
          // 暂时性失败走 RPC 通道 error envelope（renderer 给重试形态）——同族先例
          // workflow-run-events-reader 的通道二分。
          throw err
        }
        return {
          sessionId,
          runId,
          error: {
            code: 'corrupt_run_log',
            message: `workflow run log failed integrity checks (${err.kind}) for ${runId}; Recovery: the run log is authoritative append-only state — do not hand-edit; re-run the workflow or report the runId`,
          },
        }
      }
      throw err
    }
    return { sessionId, runId, events: [...events] as WorkflowEvent[] }
  }
}
