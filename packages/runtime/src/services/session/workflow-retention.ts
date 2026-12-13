/**
 * workflow run 终局留存维护（B11⑤，TERMINAL_RUN_RETENTION_DAYS = 30）。
 *
 * api.md「内置运行期常量」：终局 run（lifecycle === terminal）超过 30 天由统一留存
 * 维护直接删除 `<runId>.jsonl`；running 与 interrupted 永不按龄清理。ADR-0190 白名单
 * ③「残留文件/日志按龄清理」——判定锚 = 事件流折叠产物的 settlement.settledAt（事实
 * 源时间，非文件 mtime 推测）；触发点 = runtime 启动的一次性全会话扫描（事件驱动，
 * 零定时器零轮询）。
 *
 * 判定纪律：
 * - 只解析新格式 `<runId>.jsonl`（`*.record.jsonl` 一刀切跳过，裁决 2=A）；
 * - 折叠失败（损坏/撕裂尾）→ 跳过保留（宁可多留不可误删——删除是不可逆动作）；
 * - running / interrupted / 终局时间不可判 → 一律保留；
 * - 会话删树回收不归本模块（session-content-cascade 整树软删随删除链自动覆盖）。
 */
import { existsSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import { listNewFormatRunIds, readJournalEvents, reduce, type WorkflowRun, type WorkflowRunEvent } from '@zhushanwen/subagent-core/workflow2'
import { getSessionStoreDir } from '@taiji/shared/session-store-paths'

/** 终局留存天数（api.md TERMINAL_RUN_RETENTION_DAYS；常量单源本文件，读写同处）。 */
const TERMINAL_RUN_RETENTION_DAYS = 30

const MS_PER_DAY = 86_400_000
export const TERMINAL_RUN_RETENTION_MS = TERMINAL_RUN_RETENTION_DAYS * MS_PER_DAY

/** journal 折叠（读侧共用引擎严格读；损坏返回 undefined——保留不删）。 */
function foldJournal(journalPath: string): WorkflowRun | undefined {
  try {
    return reduce(readJournalEvents(journalPath) as WorkflowRunEvent[])
  } catch {
    return undefined
  }
}

export type WorkflowRetentionSweepResult = {
  /** 扫描的会话树数（ext-sessions 一级目录）。 */
  sessionTrees: number
  /** 扫描的 journal 文件数。 */
  journalsScanned: number
  /** 删除的过期终局 journal（`<runId>.jsonl` 文件名）。 */
  deleted: string[]
  /** 因折叠失败/终局时间不可判而保留的过期候选数（诊断面）。 */
  keptUnreadable: number
}

/**
 * 全会话 workflow run 终局留存清扫（runtime 启动一次性调用）。返回清扫结果供
 * 调用方留痕；零抛出（单目录/单文件失败跳过记 warn，不阻断启动）。
 */
export function sweepWorkflowRunRetention(dataDir: string, now: number = Date.now()): WorkflowRetentionSweepResult {
  const result: WorkflowRetentionSweepResult = { sessionTrees: 0, journalsScanned: 0, deleted: [], keptUnreadable: 0 }
  const storeDir = getSessionStoreDir(dataDir)
  if (!existsSync(storeDir)) return result
  let entries: string[]
  try {
    entries = readdirSync(storeDir)
  } catch (err) {
    console.warn(`[workflow-retention] store dir unreadable, sweep skipped: ${err instanceof Error ? err.message : String(err)}`)
    return result
  }
  for (const sid of entries) {
    const runsDir = join(storeDir, sid, 'workflow', 'runs')
    if (!existsSync(runsDir)) continue
    result.sessionTrees += 1
    for (const runId of listNewFormatRunIds(runsDir)) {
      // listNewFormatRunIds 只产 `<id>.jsonl`（排除 *.record.jsonl）——文件名信任推导单点
      const journalPath = join(runsDir, `${runId}.jsonl`)
      result.journalsScanned += 1
      const view = foldJournal(journalPath)
      if (view === undefined) {
        result.keptUnreadable += 1
        continue
      }
      // running / interrupted 永不按龄清理（B11⑤ 断言面）；terminal 以 settledAt 判龄
      if (view.lifecycle !== 'terminal') continue
      const settledAt = view.settlement?.settledAt
      if (settledAt === undefined || now - settledAt < TERMINAL_RUN_RETENTION_MS) continue
      try {
        rmSync(journalPath, { force: true })
        result.deleted.push(runId)
      } catch (err) {
        // best-effort 清扫：单档删除失败不中断整轮（其余到期档照常清理，下轮重试）
        console.warn(`[workflow-retention] failed to delete expired terminal journal ${runId}: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
  }
  return result
}
