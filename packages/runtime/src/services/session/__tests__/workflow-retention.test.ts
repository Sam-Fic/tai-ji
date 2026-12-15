// workflow-retention.test.ts — 终局 run 30 天留存清扫：journal 与其溢出产物同批回收。
//
// 真文件系统协作测试（mkdtemp 自建自清）→ 集成池
// （TAIJI_TEST_INTEGRATION=1 真跑；登记表 test-guard/integration-fs-pool.json）。
//
// 溢出产物用真实 SpillWriter 写（不手拼文件名）：清扫侧的前缀公式与写入侧同源与否
// 由本用例两头钉住——任一侧改公式而另一侧没跟，这里立刻红。

import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { SpillWriter, runArtifactsDir } from '@zhushanwen/subagent-core/workflow2'

import { INTEGRATION_TESTS_ENABLED, INTEGRATION_TESTS_SKIP_REASON } from '../../../../../../test-guard/integration-gate.ts'
import { sweepWorkflowRunRetention, TERMINAL_RUN_RETENTION_MS } from '../workflow-retention.js'

const INTEGRATION_DESCRIBE_SUFFIX = INTEGRATION_TESTS_SKIP_REASON ? `｜skip：${INTEGRATION_TESTS_SKIP_REASON}` : ''

const ROOT_SID = '0f0e0d0c-0b0a-0908-0706-050403020100'
const OLD_RUN = 'wf2-1700000000000-aaaaaaaaaaaa'
const KEPT_RUN = 'wf2-1799999999999-bbbbbbbbbbbb'
const NOW = 1_800_000_000_000

let dir: string
let runsDir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'wf2-retention-'))
  runsDir = join(dir, 'ext-sessions', ROOT_SID, 'workflow', 'runs')
  mkdirSync(runsDir, { recursive: true })
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
})

/** 写一条可折叠到 terminal 的最小事件流（run.created + run.settled）。 */
function writeTerminalJournal(runId: string, settledAt: number): string {
  const path = join(runsDir, `${runId}.jsonl`)
  const lines = [
    {
      v: 1, seq: 1, ts: settledAt - 1_000, type: 'run.created',
      runId, rootSessionId: ROOT_SID, workflowName: 'demo',
      displayScriptPath: '/tmp/demo.js', scriptSource: 'log("x");', args: {},
    },
    { v: 1, seq: 2, ts: settledAt, type: 'run.settled', outcome: 'done' },
  ]
  writeFileSync(path, lines.map((line) => JSON.stringify(line)).join('\n') + '\n', 'utf8')
  return path
}

/** 用真实 SpillWriter 落一个溢出产物（part 1）+ 完整性判据（返回绝对路径；spillRef 现为相对指针）。 */
function writeRealSpill(runId: string): { spillRef: string; digestPath: string } {
  const artifactsDir = runArtifactsDir(ROOT_SID, dir)
  const spill = new SpillWriter(artifactsDir, runId).spillIfLarge({ payload: 'A'.repeat(140_000) })
  if (spill === undefined) throw new Error('spill writer refused the oversized value')
  return { spillRef: join(artifactsDir, spill.spillRef), digestPath: `${join(artifactsDir, spill.spillRef)}.sha256` }
}

describe.skipIf(!INTEGRATION_TESTS_ENABLED)(`records：过期终局 run 连带回收溢出产物${INTEGRATION_DESCRIBE_SUFFIX}`, () => {
  it('过期 terminal run：journal + 溢出产物 + 完整性判据一并删除', () => {
    const settledAt = NOW - TERMINAL_RUN_RETENTION_MS - 1
    const journal = writeTerminalJournal(OLD_RUN, settledAt)
    const { spillRef, digestPath } = writeRealSpill(OLD_RUN)
    expect(existsSync(spillRef)).toBe(true)
    expect(existsSync(digestPath)).toBe(true)

    const result = sweepWorkflowRunRetention(dir, NOW)

    expect(result.deleted).toEqual([OLD_RUN])
    expect(existsSync(journal)).toBe(false)
    expect(existsSync(spillRef)).toBe(false)
    expect(existsSync(digestPath)).toBe(false)
    expect(result.deletedArtifacts.sort()).toEqual([spillRef.split('/').at(-1), digestPath.split('/').at(-1)].sort())
  })

  it('未到期 terminal run：journal 与溢出产物都不动（留存窗口按 settledAt 判，不按 mtime）', () => {
    const settledAt = NOW - TERMINAL_RUN_RETENTION_MS + 60_000
    const journal = writeTerminalJournal(KEPT_RUN, settledAt)
    const { spillRef, digestPath } = writeRealSpill(KEPT_RUN)

    const result = sweepWorkflowRunRetention(dir, NOW)

    expect(result.deleted).toEqual([])
    expect(existsSync(journal)).toBe(true)
    expect(existsSync(spillRef)).toBe(true)
    expect(existsSync(digestPath)).toBe(true)
  })

  it('同名前缀不越界：只回收本 runId 的产物（同目录其他 run 的产物不受伤）', () => {
    const settledAt = NOW - TERMINAL_RUN_RETENTION_MS - 1
    writeTerminalJournal(OLD_RUN, settledAt)
    const old = writeRealSpill(OLD_RUN)
    writeTerminalJournal(KEPT_RUN, NOW)
    const kept = writeRealSpill(KEPT_RUN)

    sweepWorkflowRunRetention(dir, NOW)

    expect(existsSync(old.spillRef)).toBe(false)
    expect(existsSync(kept.spillRef)).toBe(true)
    expect(existsSync(kept.digestPath)).toBe(true)
  })

  it('running / interrupted run 永不按龄清理（溢出产物同样保留）', () => {
    const journal = join(runsDir, `${OLD_RUN}.jsonl`)
    writeFileSync(
      journal,
      `${JSON.stringify({
        v: 1, seq: 1, ts: 0, type: 'run.created',
        runId: OLD_RUN, rootSessionId: ROOT_SID, workflowName: 'demo',
        displayScriptPath: '/tmp/demo.js', scriptSource: 'log("x");', args: {},
      })}\n`,
      'utf8',
    )
    const { spillRef } = writeRealSpill(OLD_RUN)

    const result = sweepWorkflowRunRetention(dir, NOW)

    expect(result.deleted).toEqual([])
    expect(result.journalsScanned).toBe(1)
    expect(existsSync(journal)).toBe(true)
    expect(existsSync(spillRef)).toBe(true)
  })

  it('wp 断言：清扫后 artifacts 目录不残留任何本 run 前缀文件', () => {
    const settledAt = NOW - TERMINAL_RUN_RETENTION_MS - 1
    writeTerminalJournal(OLD_RUN, settledAt)
    writeRealSpill(OLD_RUN)
    writeRealSpill(OLD_RUN)

    sweepWorkflowRunRetention(dir, NOW)

    const left = readdirSync(runArtifactsDir(ROOT_SID, dir)).filter((name) => name.startsWith(`wf-${OLD_RUN}-`))
    expect(left).toEqual([])
  })

  it('非 sessionId 形态一级目录被跳过（ADR-0141 遍历点纪律：不进路径拼接不误扫）', () => {
    const expired = NOW - TERMINAL_RUN_RETENTION_MS - 1
    writeTerminalJournal(OLD_RUN, expired) // 合法树：过期 terminal → 应被清扫
    const invalidNames = ['bad:sid', '.hidden', 'space id']
    for (const name of invalidNames) {
      const invalidRunsDir = join(dir, 'ext-sessions', name, 'workflow', 'runs')
      mkdirSync(invalidRunsDir, { recursive: true })
      // 与合法树同形的过期 terminal journal——旧行为会被误扫误删，新行为必须整树跳过
      writeFileSync(
        join(invalidRunsDir, `${OLD_RUN}.jsonl`),
        [
          {
            v: 1, seq: 1, ts: expired - 1_000, type: 'run.created',
            runId: OLD_RUN, rootSessionId: name, workflowName: 'demo',
            displayScriptPath: '/tmp/demo.js', scriptSource: 'log("x");', args: {},
          },
          { v: 1, seq: 2, ts: expired, type: 'run.settled', outcome: 'done' },
        ].map((line) => JSON.stringify(line)).join('\n') + '\n',
        'utf8',
      )
    }

    const result = sweepWorkflowRunRetention(dir, NOW)

    expect(result.deleted).toEqual([OLD_RUN])
    expect(result.sessionTrees).toBe(1)
    for (const name of invalidNames) {
      expect(existsSync(join(dir, 'ext-sessions', name, 'workflow', 'runs', `${OLD_RUN}.jsonl`))).toBe(true)
    }
  })
})
