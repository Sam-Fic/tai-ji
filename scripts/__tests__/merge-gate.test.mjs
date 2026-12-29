/**
 * merge 管线门禁判定回归（scripts/merge/lib/gate.mjs）。
 *
 * 判定唯一数据源 = workflow runs（「有 runs 必等全部完成才裁决」）——check-rollup
 * 轨已删除（双轨归一）。用例形态全部来自历史事故/边界：PR #45 的 rollup「部分结论
 * 未出」穿透与 v0.11.16 的半注册窗口误判（两形态均由 runs 轨语义结构性覆盖）。
 * 等待编排用注入的假 fetcher + 假时钟（sleep 计数）驱动，不触网。
 */
import { describe, it, expect } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { judgeRuns, waitForRuns, filterDependabot } from '../merge/lib/gate.mjs'
import { classifyJob, classifyRunDetail, groupLogByJob, makeCiRecovery, formatFailureReport, FAILURE_JSON_PREFIX } from '../merge/lib/ci-diagnose.mjs'

/** 假时钟 + 可编排的假 fetcher：seq 依次返回，耗尽后重复末项。 */
function fakeWorld(seq) {
  let cursor = 0
  let sleeps = 0
  const fetcher = async () => {
    const item = seq[Math.min(cursor, seq.length - 1)]
    cursor += 1
    return item
  }
  const sleep = async () => {
    sleeps += 1
  }
  return { fetcher, sleep, get sleeps() { return sleeps } }
}

describe('judgeRuns（runs 判定）', () => {
  const runItem = (status, conclusion, workflowName = 'CI', databaseId = 1) => ({ status, conclusion, workflowName, name: `${workflowName} job`, databaseId })

  it('success + skipped 计为通过；未完成计为 pending', () => {
    const v = judgeRuns([runItem('completed', 'success'), runItem('completed', 'skipped'), runItem('in_progress', null)])
    expect(v).toMatchObject({ total: 3, completed: 2, pending: 1, passed: 2 })
    expect(v.failing).toHaveLength(0)
  })

  it('completed 且非 success/skipped → 失败项（含 run id 供查看日志）', () => {
    const v = judgeRuns([runItem('completed', 'failure', 'Release', 42)])
    expect(v.failing).toEqual([{ name: 'Release', conclusion: 'failure', databaseId: 42 }])
  })

  it('conclusion 大写形态（历史 rollup 轨实测）归一化后判定正确', () => {
    const v = judgeRuns([runItem('completed', 'FAILURE', 'CI', 7)])
    expect(v.failing).toHaveLength(1)
    expect(judgeRuns([runItem('completed', 'SUCCESS'), runItem('completed', 'SKIPPED')]).failing).toHaveLength(0)
  })

  it('workflowName 缺失时回退 name 字段', () => {
    const v = judgeRuns([{ status: 'completed', conclusion: 'failure', name: 'fallback-name', databaseId: 7 }])
    expect(v.failing[0].name).toBe('fallback-name')
  })

  it('filterDependabot 剔除 Dependabot Updates（机器人红不阻塞发布）', () => {
    const runs = [runItem('completed', 'failure', 'Dependabot Updates', 1), runItem('completed', 'success', 'CI', 2)]
    expect(filterDependabot(runs)).toHaveLength(1)
    expect(filterDependabot(runs)[0].workflowName).toBe('CI')
  })
})

describe('waitForRuns（等待编排——PR 合并判定与 wait-for-ci 共用）', () => {
  const runItem = (status, conclusion, workflowName = 'CI', databaseId = 1) => ({ status, conclusion, workflowName, name: `${workflowName} job`, databaseId })

  it('runs 全部完成且无失败 → pass', async () => {
    const w = fakeWorld([[runItem('completed', 'success')]])
    const v = await waitForRuns({ fetchRuns: w.fetcher, sleep: w.sleep })
    expect(v.status).toBe('pass')
  })

  it('【v0.11.16 半注册窗口回归】run 已创建但在跑 → 等待到全部完成才裁决，绝不因「已存在的都绿」判过', async () => {
    // 旧 rollup 轨事故形态：判定起于 CI 刚触发、检查项未注册 + 只含已结论的机器人
    // 检查 → 16 秒即判「全绿」合并。runs 轨下同一时刻 = run in_progress → pending。
    const w = fakeWorld([
      [runItem('in_progress', null)],
      [runItem('in_progress', null)],
      [runItem('completed', 'success')],
    ])
    const v = await waitForRuns({ fetchRuns: w.fetcher, sleep: w.sleep })
    expect(v.status).toBe('pass')
    expect(w.sleeps).toBe(2)
  })

  it('【PR #45 同族回归】多个 run：一个完成一个在跑 → 仍 pending，全部出齐且无失败才 pass', async () => {
    const w = fakeWorld([
      [runItem('completed', 'success'), runItem('queued', null, 'CI', 2)],
      [runItem('completed', 'success'), runItem('completed', 'success', 'CI', 2)],
    ])
    const v = await waitForRuns({ fetchRuns: w.fetcher, sleep: w.sleep })
    expect(v.status).toBe('pass')
    expect(w.sleeps).toBe(1)
  })

  it('存在失败 run → fail（附失败清单与 databaseId）', async () => {
    const w = fakeWorld([[runItem('completed', 'success'), runItem('completed', 'timed_out', 'E2E', 9)]])
    const v = await waitForRuns({ fetchRuns: w.fetcher, sleep: w.sleep })
    expect(v.status).toBe('fail')
    expect(v.failing[0]).toMatchObject({ name: 'E2E', conclusion: 'timed_out' })
  })

  it('等待中途完成且失败 → fail', async () => {
    const w = fakeWorld([
      [runItem('in_progress', null)],
      [runItem('completed', 'failure', 'CI', 3)],
    ])
    const v = await waitForRuns({ fetchRuns: w.fetcher, sleep: w.sleep })
    expect(v.status).toBe('fail')
    expect(v.failing[0].databaseId).toBe(3)
  })

  it('【审查修复回归】已检测到 runs 后查询抖动（空结果）→ 继续轮询不回退 no-runs；恢复后正常裁决', async () => {
    // 审查发现 1：旧实现把「gh 失败/解析失败归一的空」当「CI 未触发」，宽限耗尽后判
    // no-runs——wait-for-ci 侧是 exit 0 放行语义，一次抖动即跳过 CI 验证
    const seq = [
      [runItem('in_progress', null)],
      [],                                  // 抖动：曾检测到 runs 后的空结果
      [runItem('in_progress', null)],
      [runItem('completed', 'success')],
    ]
    let cursor = 0
    const fetcher = async () => { const v = seq[Math.min(cursor, seq.length - 1)]; cursor += 1; return v }
    const v = await waitForRuns({ fetchRuns: fetcher, sleep: async () => {}, pollMs: 15_000, notTriggeredGraceMs: 30_000 })
    expect(v.status).toBe('pass')
  })

  it('【审查修复回归】已检测到 runs 后持续空结果 → timeout（绝不 no-runs 放行）', async () => {
    const w = fakeWorld([[runItem('in_progress', null)], []])
    const v = await waitForRuns({ fetchRuns: w.fetcher, sleep: w.sleep, deadlineMs: 60_000, pollMs: 15_000, notTriggeredGraceMs: 30_000 })
    expect(v.status).toBe('timeout')
  })

  it('30s 触发宽限内无 run → 继续等；宽限耗尽仍无 → no-runs（PR 侧 exit 1 人工确认 / main 侧 exit 0 放行，由调用方定）', async () => {
    const w = fakeWorld([[]])
    const v = await waitForRuns({ fetchRuns: w.fetcher, sleep: w.sleep, pollMs: 15_000, notTriggeredGraceMs: 30_000 })
    expect(v.status).toBe('no-runs')
    expect(w.sleeps).toBe(2) // 0s、15s 两轮空查后 30s 达宽限上限
  })

  it('宽限内 run 出现 → 进入正常等待', async () => {
    let polls = 0
    const fetcher = async () => {
      polls += 1
      return polls <= 1 ? [] : [runItem('completed', 'success')]
    }
    const v = await waitForRuns({ fetchRuns: fetcher, sleep: async () => {}, pollMs: 15_000, notTriggeredGraceMs: 30_000 })
    expect(v.status).toBe('pass')
    expect(polls).toBe(2)
  })

  it('有 run 但持续未完成到 deadline → timeout（wait-for-ci 的 exit 2 语义来源）', async () => {
    const w = fakeWorld([[runItem('queued', null)]])
    const v = await waitForRuns({ fetchRuns: w.fetcher, sleep: w.sleep, deadlineMs: 60_000, pollMs: 15_000 })
    expect(v.status).toBe('timeout')
    expect(v.pending).toBe(1)
  })

  it('【审查修复回归】首窗全程查询失败（null）→ fetch-error，绝不 no-runs（no-runs 在 wait-for-ci 侧是 exit 0 放行语义，静默跳过 main push CI 验证）', async () => {
    // 契约提醒：waitForRuns 的全部终态（pass/no-runs/fail/timeout/fetch-error）由
    // 两个消费方各自枚举处理——wait-for-ci.mjs 与 pr-merge.mjs；gate 新增终态必须
    // 同步补两侧分支（pr-merge 侧是白名单消费：非 pass 一律 exit 1 不放行合并）
    const w = fakeWorld([null])
    const v = await waitForRuns({ fetchRuns: w.fetcher, sleep: w.sleep, deadlineMs: 60_000, pollMs: 15_000, notTriggeredGraceMs: 30_000 })
    expect(v.status).toBe('fetch-error')
  })

  it('【审查修复回归】查询失败轮次不消耗 no-runs 宽限：抖动 30s 后首次「成功且空」仍走宽限，不立即判未触发放行', async () => {
    // 若宽限共用 elapsedMs，轮 3 的成功空查询（elapsed 已 30s）会立刻 no-runs——
    // 实际 CI 可能已触发只是此前查不到，宽限必须只由「成功且空」的轮次消耗
    let cursor = 0
    const seq = [
      null,                                 // 查询失败（elapsed 0s → 15s）
      null,                                 // 查询失败（elapsed 15s → 30s）
      [],                                   // 成功空：宽限计时 0s < 30s → 宽限等待
      [runItem('completed', 'success')],    // 恢复：run 出现，正常裁决
    ]
    const fetcher = async () => { const v = seq[Math.min(cursor, seq.length - 1)]; cursor += 1; return v }
    const v = await waitForRuns({ fetchRuns: fetcher, sleep: async () => {}, pollMs: 15_000, deadlineMs: 600_000, notTriggeredGraceMs: 30_000 })
    expect(v.status).toBe('pass')
  })

  it('fetchRuns 抛错/返回非数组 → 与查询失败同归 fetch-error（原 `|| echo "[]"` 的归一语义已拆除：畸形输出绝不当「查询成功且空」放行）', async () => {
    for (const bad of [async () => undefined, async () => { throw new Error('boom') }]) {
      const v = await waitForRuns({ fetchRuns: bad, sleep: async () => {}, pollMs: 15_000, deadlineMs: 30_000, notTriggeredGraceMs: 0 })
      expect(v.status).toBe('fetch-error')
    }
  })
})

describe('ci-diagnose（job 级归因与自动恢复）', () => {
  it('0 步未分 runner 的 cancelled 归为 infra-cancelled；已跑步骤的 cancelled 归为 job-cancelled', () => {
    const infra = classifyJob({ databaseId: 1, name: 'Build / Build mac', conclusion: 'cancelled', runnerName: null, steps: [] })
    expect(infra.category).toBe('infra-cancelled')
    const jobTimeout = classifyJob({
      databaseId: 2, name: 'Test runtime shard 2/2', conclusion: 'cancelled', runnerName: 'gh-runner-1',
      steps: [{ name: 'Test', status: 'completed', conclusion: 'success' }, { name: 'Slow', conclusion: 'cancelled' }],
    })
    expect(jobTimeout.category).toBe('job-cancelled')
    const failed = classifyJob({
      databaseId: 3, name: 'Lint', conclusion: 'failure',
      steps: [{ name: 'ESLint', conclusion: 'failure' }, { name: 'Setup', conclusion: 'success' }],
    })
    expect(failed.category).toBe('code-failure')
    expect(failed.failedSteps).toEqual(['ESLint'])
  })

  it('run 级整体分类：真实代码失败优先于自动重跑（混合 infra-cancelled + failure 不自动 rerun）', () => {
    const mixed = classifyRunDetail({
      databaseId: 10, name: 'CI', conclusion: 'failure',
      jobs: [
        { name: 'Build mac', conclusion: 'cancelled', steps: [] },
        { name: 'Test', conclusion: 'failure', steps: [{ name: 'vitest', conclusion: 'failure' }] },
      ],
    })
    expect(mixed.category).toBe('code-failure')
  })

  it('groupLogByJob 按首列 job 名分桶并剥前缀；无制表符续行归同桶', () => {
    const m = groupLogByJob('Lint\tESLint\tError A\n续行详情\nTest\tvitest\tFAIL B\n')
    expect(m.get('Lint')).toEqual(['ESLint\tError A', '续行详情'])
    expect(m.get('Test')).toEqual(['vitest\tFAIL B'])
  })

  it('infra-cancelled 自动触发 gh run rerun 并冷却期内不重复 rerun，恢复后轮询至 pass', async () => {
    const calls = []
    let clock = 100_000
    const fakeRun = (cmd, args) => {
      calls.push([cmd, ...args].join(' '))
      if (args[0] === 'run' && args[1] === 'view' && args.includes('--log-failed')) return { ok: true, stdout: '' }
      if (args[0] === 'run' && args[1] === 'view') {
        return { ok: true, stdout: JSON.stringify({ databaseId: 77, name: 'CI', jobs: [{ name: 'Build mac', conclusion: 'cancelled', steps: [] }] }) }
      }
      if (args[0] === 'run' && args[1] === 'rerun') return { ok: true, stdout: '' }
      return { ok: false, stdout: '' }
    }
    const dir = mkdtempSync(join(tmpdir(), 'ci-diag-'))
    try {
      const rec = makeCiRecovery({ repo: 'o/r', logDir: dir, runImpl: fakeRun, now: () => clock })
      // 第 1 轮全 completed 失败 → 自动 rerun → 第 2 轮仍 completed 但在冷却期（不重复 rerun）→ 第 3 轮转 in_progress → pass
      const seq = [
        [{ status: 'completed', conclusion: 'failure', workflowName: 'CI', databaseId: 77 }],
        [{ status: 'completed', conclusion: 'failure', workflowName: 'CI', databaseId: 77 }],
        [{ status: 'in_progress', conclusion: null, workflowName: 'CI', databaseId: 77 }],
        [{ status: 'completed', conclusion: 'success', workflowName: 'CI', databaseId: 77 }],
      ]
      let i = 0
      const v = await waitForRuns({
        fetchRuns: async () => seq[Math.min(i++, seq.length - 1)],
        sleep: async () => { clock += 15_000 },
        pollMs: 15_000,
        deadlineMs: 600_000,
        recoverFailed: rec.recoverFailed,
        collectTimeoutDiagnosis: rec.collectTimeoutDiagnosis,
      })
      expect(v.status).toBe('pass')
      expect(calls.filter((c) => c.includes('rerun'))).toHaveLength(1)
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('真实代码失败不自动 rerun：返回 diagnosis 含失败步骤/日志落盘路径，摘要末行带机器 JSON', async () => {
    const fakeRun = (cmd, args) => {
      if (args[0] === 'run' && args[1] === 'rerun') throw new Error('code failure must not rerun')
      if (args[0] === 'run' && args[1] === 'view' && args.includes('--log-failed')) {
        return { ok: true, stdout: 'Test\tvitest\nFAIL src/foo.test.ts:12 AssertionError: expected 1 to be 2\n' }
      }
      return {
        ok: true,
        stdout: JSON.stringify({
          databaseId: 88, name: 'CI',
          jobs: [{ databaseId: 901, name: 'Test', conclusion: 'failure', steps: [{ name: 'vitest', conclusion: 'failure' }] }],
        }),
      }
    }
    const dir = mkdtempSync(join(tmpdir(), 'ci-diag-code-'))
    try {
      const rec = makeCiRecovery({ repo: 'o/r', logDir: dir, runImpl: fakeRun })
      const w = fakeWorld([[{ status: 'completed', conclusion: 'failure', workflowName: 'CI', databaseId: 88 }]])
      const v = await waitForRuns({ fetchRuns: w.fetcher, sleep: w.sleep, recoverFailed: rec.recoverFailed })
      expect(v.status).toBe('fail')
      expect(v.diagnosis.kind).toBe('ci-code-failure')
      const job = v.diagnosis.runs[0].jobs[0]
      expect(job.failedSteps).toEqual(['vitest'])
      expect(existsSync(job.logFile)).toBe(true)
      expect(readFileSync(job.logFile, 'utf8')).toContain('AssertionError')
      const report = formatFailureReport(v.diagnosis)
      const lastLine = report.split('\n').at(-1)
      expect(lastLine.startsWith(FAILURE_JSON_PREFIX)).toBe(true)
      expect(JSON.parse(lastLine.slice(FAILURE_JSON_PREFIX.length)).runs[0].runId).toBe(88)
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
    }
  })

  it('job-cancelled（步骤超时取消）只自动重跑 1 次，再次取消后停回并带诊断', async () => {
    let reruns = 0
    const fakeRun = (cmd, args) => {
      if (args[0] === 'run' && args[1] === 'rerun') { reruns += 1; return { ok: true, stdout: '' } }
      if (args[0] === 'run' && args[1] === 'view' && args.includes('--log-failed')) return { ok: true, stdout: '' }
      return {
        ok: true,
        stdout: JSON.stringify({
          databaseId: 99, name: 'CI',
          jobs: [{ databaseId: 902, name: 'Shard 2', conclusion: 'cancelled', runnerName: 'r1', steps: [{ name: 'vitest', conclusion: 'cancelled', startedAt: '2026-01-01T00:00:00Z' }] }],
        }),
      }
    }
    const rec = makeCiRecovery({ runImpl: fakeRun, cooldownMs: 1000, now: (() => { let t = 1; return () => (t += 10_000) })() })
    const w = fakeWorld([[{ status: 'completed', conclusion: 'failure', workflowName: 'CI', databaseId: 99 }]])
    const v = await waitForRuns({
      fetchRuns: w.fetcher, sleep: async () => {}, pollMs: 1, deadlineMs: 600_000,
      recoverFailed: rec.recoverFailed,
    })
    expect(v.status).toBe('fail')
    expect(reruns).toBe(1)
    expect(v.diagnosis.runs[0].jobs[0].category).toBe('job-cancelled')
  })
})
