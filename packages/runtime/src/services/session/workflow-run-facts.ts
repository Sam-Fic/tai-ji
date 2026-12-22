/**
 * workflow run 事实查询（B6 事实源迁移）：runtime 侧 running / 删除拦截判据。
 *
 * 数据源 = 新域 run log 磁盘真相（`<dataDir>/ext-sessions/<sid>/workflow/runs/<runId>.jsonl`，
 * isWorkflowRunId 过滤）——逐 run 读事件流后经领域 replayRun 折叠，status === 'running'
 * 即运行中。读失败（缺失/损坏/非常规文件）按「不在跑」保守跳过（单 run 损坏不拖垮
 * 其他 run 的判据；事件流本身是权威事实源，非本模块裁决范围）。
 */
import { readdirSync } from 'node:fs'

import {
  isOwnerAlive,
  isWorkflowRunId,
  readRunLogEvents,
  replayRun,
  workflowRunLogPath,
  workflowRunsDir,
  type OwnerLiveness,
  type WorkflowRun,
} from '@zhushanwen/subagent-core/workflow'

/** 运行中 run 事实（runId + owner 活性三态；无 owner 的 running 视为未知）。 */
export interface RunningWorkflowRunFact { // oe-exempt:20261221:framework:runtime workflow running 事实跨服务边界契约（control/session-service/session-summary 多消费方，单实现常态）
  runId: string
  ownerAlive: OwnerLiveness
}

/** runs 目录白名单枚举（readdir + isWorkflowRunId 过滤；目录不在场 = 无 run）。 */
function listWorkflowRunIds(sessionId: string, dataDir?: string): string[] {
  let entries: string[]
  try {
    entries = readdirSync(workflowRunsDir(sessionId, dataDir))
  } catch {
    return []
  }
  return entries
    .filter((name) => name.endsWith('.jsonl') && isWorkflowRunId(name.slice(0, -'.jsonl'.length)))
    .map((name) => name.slice(0, -'.jsonl'.length))
}

/** 单 run 折叠（读失败 / 损坏 → undefined，调用方跳过）。 */
function foldRunLog(sessionId: string, runId: string, dataDir?: string): WorkflowRun | undefined {
  try {
    return replayRun([...readRunLogEvents(workflowRunLogPath(sessionId, runId, dataDir))])
  } catch {
    return undefined
  }
}

/** 该会话全部运行中 run 的 facts（status === 'running'；按 runId 升序稳定）。 */
export function listRunningWorkflowRuns(sessionId: string, dataDir?: string): RunningWorkflowRunFact[] {
  const running: RunningWorkflowRunFact[] = []
  for (const runId of listWorkflowRunIds(sessionId, dataDir).sort()) {
    const run = foldRunLog(sessionId, runId, dataDir)
    if (run === undefined || run.status !== 'running') continue
    const ownerAlive: OwnerLiveness = run.owner === undefined ? 'unknown' : isOwnerAlive(run.owner)
    running.push({ runId, ownerAlive })
  }
  return running
}

/** 该会话是否存在运行中 workflow run（edit-resend / revoke 拒绝门判据）。 */
export function hasRunningWorkflowRun(sessionId: string, dataDir?: string): boolean {
  return listRunningWorkflowRuns(sessionId, dataDir).length > 0
}

/** 该会话运行中 workflow run 计数（session-summary runningWorkflows 事实源）。 */
export function countRunningWorkflowRuns(sessionId: string, dataDir?: string): number {
  return listRunningWorkflowRuns(sessionId, dataDir).length
}

/**
 * 阻止会话删除的运行中 workflow run 清单（设计 §10「删除会话（存在 live writer）→
 * 拒绝并提示（先停 run）」）：磁盘 running 且 owner 非 dead（owner 存活 / 未知
 * fail-closed 均拒绝）。owner dead 的崩溃残留不阻止删除（随整树回收）。
 */
export function listBlockingWorkflowRuns(sessionId: string, dataDir?: string): RunningWorkflowRunFact[] {
  return listRunningWorkflowRuns(sessionId, dataDir).filter((fact) => fact.ownerAlive !== 'dead')
}
