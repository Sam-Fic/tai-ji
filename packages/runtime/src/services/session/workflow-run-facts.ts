/**
 * workflow run 事实查询（B6 事实源迁移）：runtime 侧 running / 删除拦截判据。
 *
 * 数据源 = 新域 run log 磁盘真相（`<dataDir>/ext-sessions/<sid>/workflow/runs/<runId>.jsonl`，
 * isWorkflowRunId 过滤）——逐 run 读事件流后经领域 replayRun 折叠，status === 'running'
 * 即运行中。dataDir 显式传 `getDataDir()`（缺省参数内部同样回落 `getDataDir()`，绝不落
 * subagent-core 的 `getEngineDataDir()` 宿主回落——裸跑无 env 时抛 `core_host_not_configured`）。
 *
 * 读失败分形：run log 缺失（ENOENT / RunLogStoreError 'missing'）= 正常不在跑，静默跳过；
 * 其余失败（损坏 / seq 断档 / 非常规文件 / IO 异常）`logger.warn` 留痕后跳过该 run，不拖垮
 * 整表、不再静默吞成无迹可寻的空。
 *
 * 对外判据口径（P1-7 对齐删除门）：owner 已死的 `status:'running'` 是 owner 进程崩溃残留
 * （run log 尚未来得及写中断事件），不视为「本机仍在运行」——`hasRunningWorkflowRun`
 * 与 `countRunningWorkflowRuns` 与 `listBlockingWorkflowRuns` 同判据排除 `ownerAlive ===
 * 'dead'`；owner 存活 / 未知（fail-closed）仍计入。三者全同步（isOwnerAlive 为同步探针）。
 */
import { readdirSync } from 'node:fs'

import { getDataDir } from '@taiji/shared/paths'
import {
  isOwnerAlive,
  isWorkflowRunId,
  readRunLogEvents,
  replayRun,
  RunLogStoreError,
  workflowRunLogPath,
  workflowRunsDir,
  type OwnerLiveness,
  type WorkflowRun,
} from '@zhushanwen/subagent-core/workflow'

import { logger } from '../../infra/logger.js'
import { isEnoent, toErrorMessage } from '../../utils/errors.js'

/** 运行中 run 事实（runId + owner 活性三态；无 owner 的 running 视为未知）。 */
export interface RunningWorkflowRunFact { // oe-exempt:20261221:framework:runtime workflow running 事实跨服务边界契约（control/session-service/session-summary 多消费方，单实现常态）
  runId: string
  ownerAlive: OwnerLiveness
}

/** runs 目录白名单枚举（readdir + isWorkflowRunId 过滤；目录不在场 = 无 run；非 ENOENT warn）。 */
function listWorkflowRunIds(sessionId: string, dataDir: string): string[] {
  try {
    const entries = readdirSync(workflowRunsDir(sessionId, dataDir))
    return entries
      .filter((name) => name.endsWith('.jsonl') && isWorkflowRunId(name.slice(0, -'.jsonl'.length)))
      .map((name) => name.slice(0, -'.jsonl'.length))
  } catch (err) {
    if (!isEnoent(err)) {
      logger.warn('[workflow-run-facts] runs dir enumeration failed (non-ENOENT)', { sessionId, error: toErrorMessage(err) })
    }
    return []
  }
}

/** 单 run 折叠（missing 正常跳过；损坏/IO 等其它错误 warn 留痕后返回 undefined，调用方跳过）。 */
function foldRunLog(sessionId: string, runId: string, dataDir: string): WorkflowRun | undefined {
  try {
    return replayRun([...readRunLogEvents(workflowRunLogPath(sessionId, runId, dataDir))])
  } catch (err) {
    if (err instanceof RunLogStoreError && err.kind === 'missing') return undefined
    if (isEnoent(err)) return undefined
    logger.warn('[workflow-run-facts] run log read/replay failed (non-missing) — skipping run', {
      sessionId,
      runId,
      error: toErrorMessage(err),
    })
    return undefined
  }
}

/** 该会话全部 status === 'running' 的磁盘 run facts（含 owner dead 残留；调用方按需过滤）。 */
export function listRunningWorkflowRuns(sessionId: string, dataDir?: string): RunningWorkflowRunFact[] {
  const base = dataDir ?? getDataDir()
  const running: RunningWorkflowRunFact[] = []
  for (const runId of listWorkflowRunIds(sessionId, base).sort()) {
    const run = foldRunLog(sessionId, runId, base)
    if (run === undefined || run.status !== 'running') continue
    const ownerAlive: OwnerLiveness = run.owner === undefined ? 'unknown' : isOwnerAlive(run.owner)
    running.push({ runId, ownerAlive })
  }
  return running
}

/** 该会话是否存在运行中 workflow run（edit-resend / revoke 拒绝门判据；排除 owner dead 残留）。 */
export function hasRunningWorkflowRun(sessionId: string, dataDir?: string): boolean {
  return listBlockingWorkflowRuns(sessionId, dataDir).length > 0
}

/** 该会话运行中 workflow run 计数（session-summary runningWorkflows 事实源；排除 owner dead 残留）。 */
export function countRunningWorkflowRuns(sessionId: string, dataDir?: string): number {
  return listBlockingWorkflowRuns(sessionId, dataDir).length
}

/**
 * 阻止会话删除 / 判为仍在运行的 workflow run 清单（owner 非 dead：存活或未知 fail-closed）。
 * owner dead 的崩溃残留不计入（撤回/删除/计数三处同口径）。
 */
export function listBlockingWorkflowRuns(sessionId: string, dataDir?: string): RunningWorkflowRunFact[] {
  return listRunningWorkflowRuns(sessionId, dataDir).filter((fact) => fact.ownerAlive !== 'dead')
}
