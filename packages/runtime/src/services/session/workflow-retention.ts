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
 * - **溢出产物随 journal 连带回收**：`artifacts/wf-<runId>-*.json`（及其 `.sha256` 完整性
 *   判据）是同一 run 的结果副本（可含用户凭据），只删 journal 会留下无主孤儿且不在任何
 *   后续清扫的管辖内；`running/interrupted` 的产物同样不按龄清理。
 * - 会话删树回收不归本模块（session-content-cascade 整树软删随删除链自动覆盖）。
 */
import { existsSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import { listNewFormatRunIds, readJournalEvents, reduce, runArtifactsDir, type WorkflowRun, type WorkflowRunEvent } from '@zhushanwen/subagent-core/workflow2'
import { getSessionStoreDir, getSessionWorkflowRunsDir, isPiSessionId } from '@taiji/shared/session-store-paths'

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
  /** 随 journal 连带回收的溢出产物文件名（`wf-<runId>-*.json[.sha256]`）。 */
  deletedArtifacts: string[]
  /** 因折叠失败/终局时间不可判而保留的过期候选数（诊断面）。 */
  keptUnreadable: number
}

/**
 * 单 run 溢出产物回收（含完整性判据 sidecar）。
 *
 * 文件名前缀公式与 storage/journal-store 的 `spillFilePath`/`spillFileNamePrefix` 同源：
 * `wf-<runId>-<part>.json`。此处以局部常量镜像（runtime 只消费 barrel，不能 deep import
 * storage），漂移由 runtime 单测 `workflow-retention.test.ts` 用真实 SpillWriter 两头钉住。
 */
function removeRunArtifacts(dataDir: string, rootSessionId: string, runId: string): string[] {
  const artifactsDir = runArtifactsDir(rootSessionId, dataDir)
  let names: string[]
  try {
    names = readdirSync(artifactsDir)
  } catch {
    return [] // 无 artifacts 目录（从未溢出）/ 目录不可读：不阻断清扫
  }
  const prefix = `wf-${runId}-`
  const removed: string[] = []
  for (const name of names) {
    if (!name.startsWith(prefix)) continue
    if (!name.endsWith('.json') && !name.endsWith('.json.sha256')) continue
    try {
      rmSync(join(artifactsDir, name), { force: true })
      removed.push(name)
    } catch (err) {
      // best-effort：单产物删除失败不中断整轮清理（其余到期档照常回收）。
      console.warn(`[workflow-retention] failed to delete spill artifact ${name}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  return removed
}

/**
 * 全会话 workflow run 终局留存清扫（runtime 启动一次性调用）。返回清扫结果供
 * 调用方留痕；零抛出（单目录/单文件失败跳过记 warn，不阻断启动）。
 */
export function sweepWorkflowRunRetention(dataDir: string, now: number = Date.now()): WorkflowRetentionSweepResult {
  const result: WorkflowRetentionSweepResult = { sessionTrees: 0, journalsScanned: 0, deleted: [], deletedArtifacts: [], keptUnreadable: 0 }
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
    // ADR-0141 遍历点纪律：一级目录名必须过 isPiSessionId 同域校验，非合法形态一律
    // 跳过——存储树一级目录名即 sessionId，非法名（冒号/空格/前导点/路径片段）不进
    // 路径拼接，不误扫垃圾目录、无穿越面。
    if (!isPiSessionId(sid)) continue
    // 路径纯公式单源（shared getSessionWorkflowRunsDir——禁手拼第二实现，与
    // journal-store 写侧同一推导）。
    const runsDir = getSessionWorkflowRunsDir(sid, dataDir)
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
        // journal 已删 → 它的溢出产物已无任何引用方（无主孤儿），同批回收。
        // 顺序：先删 journal（权威事实的载体）再删产物——中途崩溃时最多留下孤儿产物，
        // 不会出现「产物已消失但 journal 仍在」的可回放性损伤。
        result.deletedArtifacts.push(...removeRunArtifacts(dataDir, sid, runId))
      } catch (err) {
        // best-effort 清扫：单档删除失败不中断整轮（其余到期档照常清理，下轮重试）
        console.warn(`[workflow-retention] failed to delete expired terminal journal ${runId}: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
  }
  return result
}
