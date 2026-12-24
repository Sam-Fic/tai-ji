/**
 * workflow-next 投影 IO 的 fs 实装（infra 层）：run log 目录白名单枚举（readdir + isWorkflowRunId
 * 过滤）+ 单 run 事件流全量冷读（barrel readRunLogEventsWithBytes）+ run log size（statSync）。
 * 路径推导只走 barrel（workflowRunsDir / workflowRunLogPath）。services 侧只持
 * WorkflowNextProjectionIo 接口、由组合根构造投影时注入本工厂返回值（C-comm-03：services 层
 * 零 node:fs）。
 */
import { readdirSync, statSync } from 'node:fs'

import { getDataDir } from '@taiji/shared/paths'
import {
  isWorkflowRunId,
  readRunLogEventsWithBytes,
  workflowRunLogPath,
  workflowRunsDir,
} from '@zhushanwen/subagent-core/workflow'

import { logger } from '../logger.js'
import { isEnoent, toErrorMessage } from '../../utils/errors.js'
import type { WorkflowNextProjectionIo } from '../../services/ports/workflow-next-projection-io.js'

/** run log 目录枚举（readdir + isWorkflowRunId 白名单过滤；目录不在场 ENOENT = 枚举成功且无 run；非 ENOENT 异常 warn 并抛出，不伪装空目录）。 */
function listRunIdsFromDisk(sessionId: string, base: string): string[] {
  try {
    const entries = readdirSync(workflowRunsDir(sessionId, base))
    return entries
      .filter((name) => name.endsWith('.jsonl') && isWorkflowRunId(name.slice(0, -'.jsonl'.length)))
      .map((name) => name.slice(0, -'.jsonl'.length))
  } catch (err) {
    if (isEnoent(err)) return []
    logger.warn('[workflow-next-projection] list runs dir failed', { sessionId, error: toErrorMessage(err) })
    throw err
  }
}

/** 投影 IO 工厂：barrel 路径推导 + readRunLogEventsWithBytes 直读（常规文件前置/EOF 残余尾忽略语义在 barrel）。 */
export function createWorkflowNextProjectionIo(dataDir?: string): WorkflowNextProjectionIo {
  const base = dataDir ?? getDataDir()
  return {
    listRunIds: (sessionId) => listRunIdsFromDisk(sessionId, base),
    readEvents: (sessionId, runId) => {
      const { events, consumedBytes } = readRunLogEventsWithBytes(workflowRunLogPath(sessionId, runId, base))
      return { events, consumedBytes }
    },
    statSize: (sessionId, runId) => {
      try {
        return statSync(workflowRunLogPath(sessionId, runId, base)).size
      } catch (err) {
        if (!isEnoent(err)) {
          logger.warn('[workflow-next-projection] stat run log size failed', { sessionId, runId, error: toErrorMessage(err) })
        }
        return undefined
      }
    },
  }
}
