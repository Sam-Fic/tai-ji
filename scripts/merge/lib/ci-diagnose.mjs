/**
 * ci-diagnose.mjs — CI job 级失败归因、基础设施取消自动重跑与失败详情采集（merge 管线共用）
 *
 * 为什么存在（2026-12 v0.13.21 发布复盘）：
 *   旧判定只看 workflow run 级 conclusion——runner 排队满 15 分钟无人认领被取消的 job
 *  （conclusion=cancelled、0 步骤执行）也被当成「代码失败」，pr-merge 立即退出失败并终止
 *  整条 merge workflow，主 agent 只能再调多轮 gh 查 job 详情并手工 rerun。
 *
 * 分层职责：
 *   - 纯函数层（classifyJob / classifyRunDetail / groupLogByJob / buildExcerpt）不碰 IO，
 *     单测直接喂 gh JSON / 日志文本断言分类与摘要；
 *   - 编排层（makeCiRecovery）所有子进程调用经注入的 runImpl（生产 = lib/exec.mjs run），
 *     无跨实例模块级可变状态（重跑次数与冷却按 runId 记在本闭包实例内）。
 *
 * 自动重跑纪律：
 *   - 只对「取消」类失败自动 rerun：infra-cancelled（0 步骤执行、未分到 runner）每次自动重跑
 *     （受 maxAutoReruns 总额与单 run 次数上限约束）；job-cancelled（已有步骤执行后被取消，
 *     如 job timeout-minutes 超时取消）单 run 允许自动重跑 maxJobCancelReruns 次（默认 1 次，
 *     覆盖偶发 shard 超时，超限按真实失败停回）。
 *   - 重跑后 GitHub API 状态传播有秒级延迟，同一 run 在 cooldownMs 内不重复发起 rerun
 *     （返回 retry=true 继续轮询，由 gate.mjs 的 sleep 推进，不空转轰炸 rerun 接口）。
 *   - 真实 failure 不自动 rerun：当场采集失败 job/step 清单 + 每失败 job 完整日志落盘 +
 *     关键尾部内联，供 workflow 终态 error 直接携带，无需主 agent 再调 gh。
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { run as defaultRun } from './exec.mjs'

/** 机器可读失败块的行前缀：workflow 从 stdout 尾部提取单行 JSON 进结构化 failure 返回。 */
export const FAILURE_JSON_PREFIX = 'CI_FAILURE_JSON:'

const norm = (v) => (v == null ? '' : String(v).toLowerCase())

/** job 是否已有步骤真正开始执行（区分「未分 runner 被取消」与「跑了一半被取消/超时」）。 */
function hasExecutedSteps(job) {
  if (typeof job?.runnerName === 'string' && job.runnerName !== '') return true
  const steps = Array.isArray(job?.steps) ? job.steps : []
  return steps.some((s) => {
    if (!s || typeof s !== 'object') return false
    if (s.startedAt != null && s.startedAt !== '') return true
    const c = norm(s.conclusion)
    return c !== '' && c !== 'skipped'
  })
}

function failedStepNames(job) {
  const out = []
  for (const s of Array.isArray(job?.steps) ? job.steps : []) {
    const c = norm(s?.conclusion)
    if (s && c !== '' && c !== 'success' && c !== 'skipped' && c !== 'cancelled') out.push(String(s.name ?? '(unnamed step)'))
  }
  return out
}

function classifyCancelledJob(job, base) {
  if (!hasExecutedSteps(job)) {
    return { ...base, category: 'infra-cancelled', reason: 'runner 未认领/排队超时取消（0 步骤执行，非代码失败）' }
  }
  return { ...base, category: 'job-cancelled', reason: 'job 在步骤执行期间被取消（job 超时或外部取消）' }
}

/** 单个 job 归因（纯函数）：ok / infra-cancelled / job-cancelled / code-failure。 */
export function classifyJob(job) {
  const conclusion = norm(job?.conclusion)
  const base = {
    databaseId: job?.databaseId ?? null,
    name: String(job?.name ?? '(unnamed job)'),
    conclusion: job?.conclusion ?? null,
    failedSteps: failedStepNames(job),
  }
  if (conclusion === 'success' || conclusion === 'skipped' || conclusion === '') return { ...base, category: 'ok', reason: '' }
  if (conclusion === 'cancelled') return classifyCancelledJob(job, base)
  const reason = base.failedSteps.length > 0 ? `失败步骤：${base.failedSteps.join('、')}` : `conclusion=${String(job?.conclusion)}`
  return { ...base, category: 'code-failure', reason }
}

/**
 * 单个 run 的 job 详情归因（纯函数）。整体等级 = 最严重项：
 * code-failure > job-cancelled > infra-cancelled（混合失败按真实代码失败优先停回，
 * 不盲目 rerun 掩盖代码错误）。
 */
function worstJobCategory(badJobs) {
  const cats = new Set(badJobs.map((j) => j.category))
  if (cats.has('code-failure')) return 'code-failure'
  if (cats.has('job-cancelled')) return 'job-cancelled'
  if (cats.has('infra-cancelled')) return 'infra-cancelled'
  return 'ok'
}

export function classifyRunDetail(detail) {
  const jobs = (Array.isArray(detail?.jobs) ? detail.jobs : []).map(classifyJob)
  const badJobs = jobs.filter((j) => j.category !== 'ok')
  const category = worstJobCategory(badJobs)
  return {
    runId: detail?.databaseId ?? null,
    runName: String(detail?.name ?? detail?.workflowName ?? '(workflow)'),
    runUrl: detail?.url ?? null,
    headSha: detail?.headSha ?? null,
    category,
    jobs: badJobs,
  }
}

/** gh run view --log-failed 纯文本按首列 job 名分桶（无制表符分隔的行并入上一桶）。 */
export function groupLogByJob(rawLog) {
  const byJob = new Map()
  let lastJob = '(unattributed)'
  for (const raw of String(rawLog ?? '').split('\n')) {
    if (raw === '') continue
    const idx = raw.indexOf('\t')
    const jobName = idx > 0 ? raw.slice(0, idx).trim() : lastJob
    lastJob = jobName
    if (!byJob.has(jobName)) byJob.set(jobName, [])
    byJob.get(jobName).push(idx > 0 ? raw.slice(idx + 1) : raw)
  }
  return byJob
}

/** 每失败 job 日志尾部摘要行数（控制内联体量，全文已无损落盘）。 */
const EXCERPT_LINES = 25

export function buildExcerpt(lines, n = EXCERPT_LINES) {
  const arr = Array.isArray(lines) ? lines : []
  return arr.slice(Math.max(0, arr.length - n)).join('\n')
}

/**
 * 拉取单 run 的 jobs 详情 JSON；查询失败返回 null（调用方按「归因不可得 → 保守不自动重跑」处理，
 * 绝不把「查不到详情」当成「基础设施取消」放行重跑）。
 */
function fetchRunJobs(runId, repo, runImpl = defaultRun) {
  const args = ['run', 'view', String(runId), '--json', 'jobs,name,url,databaseId,headSha,conclusion']
  if (repo) args.push('--repo', repo)
  const res = runImpl('gh', args, { stdio: 'capture' })
  if (!res.ok) return null
  try {
    const j = JSON.parse(res.stdout)
    return j && typeof j === 'object' ? j : null
  } catch {
    return null
  }
}

function writeTextSafe(path, content) {
  if (path === '') return
  try { writeFileSync(path, content, 'utf8') } catch { /* 落盘失败仍保留内联摘要与路径信息 */ }
}

function attachRunFailureLogs(r, { repo, logDir, runImpl, perJobLogFiles }) {
  const args = ['run', 'view', String(r.runId), '--log-failed']
  if (repo) args.push('--repo', repo)
  const res = runImpl('gh', args, { stdio: 'capture' })
  const grouped = res.ok ? groupLogByJob(res.stdout) : new Map()
  const runLogPath = logDir !== '' ? join(logDir, `ci-failure-run-${r.runId}.log`) : ''
  if (res.ok) writeTextSafe(runLogPath, res.stdout)
  for (const j of r.jobs) {
    const lines = grouped.get(j.name) ?? []
    const jobLogPath = perJobLogFiles && logDir !== '' && lines.length > 0
      ? join(logDir, `ci-failure-${r.runId}-${j.databaseId ?? encodeURIComponent(j.name)}.log`)
      : ''
    writeTextSafe(jobLogPath, lines.join('\n') + '\n')
    j.logFile = jobLogPath || runLogPath
    j.excerpt = buildExcerpt(lines)
  }
}

/** 采集失败 run 的完整失败日志 + 每失败 job 摘要，返回 diagnosis 结构（纯 IO 注入可测）。 */
function collectFailureDiagnosis(classifiedRuns, { repo = '', logDir = '', runImpl = defaultRun, perJobLogFiles = true } = {}) {
  if (logDir !== '') {
    try { mkdirSync(logDir, { recursive: true }) } catch { /* 写盘失败不阻断摘要返回 */ }
  }
  for (const r of classifiedRuns) {
    attachRunFailureLogs(r, { repo, logDir, runImpl, perJobLogFiles })
  }
  const codeFailures = classifiedRuns.filter((r) => r.category === 'code-failure').length
  return {
    kind: codeFailures > 0 ? 'ci-code-failure' : 'ci-cancelled-unresolved',
    summary: summarizeClassified(classifiedRuns),
    runs: classifiedRuns,
  }
}

function summarizeClassified(classifiedRuns) {
  const parts = []
  for (const r of classifiedRuns) {
    const counts = { 'code-failure': 0, 'job-cancelled': 0, 'infra-cancelled': 0 }
    for (const j of r.jobs) if (counts[j.category] !== undefined) counts[j.category] += 1
    parts.push(`${r.runName}(${r.runId}): 代码失败 ${counts['code-failure']} / 执行中取消 ${counts['job-cancelled']} / runner 未认领取消 ${counts['infra-cancelled']}`)
  }
  return parts.join('；')
}

/**
 * 面向人/模型的紧凑文本摘要（控制在 45 行内 + 最后一行 CI_FAILURE_JSON，保证 workflow
 * 只读 stdout 尾部 50~80 行时摘要与完整 JSON 都在内）。
 */
export function formatFailureReport(diagnosis, { maxLinesPerJob = 12 } = {}) {
  const lines = []
  for (const r of diagnosis.runs ?? []) {
    lines.push(`Run ${r.runName} #${r.runId}${r.runUrl ? ` (${r.runUrl})` : ''} [${r.category}]`)
    for (const j of r.jobs ?? []) {
      lines.push(`  - job ${j.name} (${j.conclusion}, ${j.category}): ${j.reason}`)
      if (j.logFile) lines.push(`    完整失败日志: ${j.logFile}`)
      if (j.excerpt) {
        const exLines = j.excerpt.split('\n').slice(-maxLinesPerJob)
        for (const el of exLines) lines.push(`    | ${el.slice(0, 220)}`)
      }
    }
  }
  // 超长防御：保留前 40 行 + 完整 JSON 行（JSON 含全部结构化字段与日志路径，非丢失信息）
  const head = lines.length > 42 ? [...lines.slice(0, 40), `（其余 ${lines.length - 40} 行摘要省略，完整见各 job 日志文件与下方 JSON）`] : lines
  const jsonLine = FAILURE_JSON_PREFIX + JSON.stringify(diagnosis)
  return [...head, jsonLine].join('\n')
}

/**
 * 工厂：创建一次发布 CI 等待共用的恢复/诊断闭包（状态只活在本次调用内）。
 *
 * 返回给 gate.mjs / pollRunForTag 的两个回调：
 *   recoverFailed(failingRuns) → { retry: boolean, diagnosis?: object, message?: string }
 *   collectCurrent(runs) → diagnosis（超时未过时诊断用）
 */
export function makeCiRecovery({
  repo = '',
  logDir = '',
  runImpl = defaultRun,
  log = () => {},
  now = () => Date.now(),
  maxAutoReruns = 8,
  maxJobCancelReruns = 1,
  cooldownMs = 20_000,
} = {}) {
  const stateByRun = new Map() // runId → { autoCount, jobCancelCount, lastRerunAt }
  let totalAutoReruns = 0

  function stOf(runId) {
    if (!stateByRun.has(runId)) stateByRun.set(runId, { autoCount: 0, jobCancelCount: 0, lastRerunAt: 0 })
    return stateByRun.get(runId)
  }

  function triggerRerun(runId) {
    const args = ['run', 'rerun', String(runId), '--failed']
    if (repo) args.push('--repo', repo)
    const res = runImpl('gh', args, { stdio: 'capture' })
    return res.ok
  }

  function fetchClassifiedRuns(failingRuns) {
    const classified = []
    for (const f of failingRuns ?? []) {
      if (f?.databaseId == null) return null
      const detail = fetchRunJobs(f.databaseId, repo, runImpl)
      if (detail === null) return null
      classified.push(classifyRunDetail(detail))
    }
    return classified
  }

  /** 单 run 重跑决策：null = 不可恢复停回；'cooldown' = 冷却期内无需重发指令；对象 = 发起重跑。 */
  function planOneRerun(c, nowMs) {
    const st = stOf(c.runId)
    if (st.lastRerunAt > 0 && nowMs - st.lastRerunAt < cooldownMs) return 'cooldown'
    if (c.category === 'infra-cancelled' && (totalAutoReruns >= maxAutoReruns || st.autoCount >= maxAutoReruns)) {
      log(`CI 自动重跑次数已达上限（${maxAutoReruns}）——runner 持续未认领，停回人工处理`)
      return null
    }
    if (c.category === 'job-cancelled' && st.jobCancelCount >= maxJobCancelReruns) {
      log(`run ${c.runId} 的执行中取消已自动重跑 ${st.jobCancelCount} 次仍再发——按失败停回`)
      return null
    }
    return { runId: c.runId, kind: c.category }
  }

  function executeOneRerun(req, nowMs) {
    const ok = triggerRerun(req.runId)
    const st = stOf(req.runId)
    st.lastRerunAt = nowMs
    if (!ok) {
      log(`CI 自动重跑指令失败（run ${req.runId}）——本轮继续轮询，下轮重试`)
      return
    }
    st.autoCount += 1
    if (req.kind === 'job-cancelled') st.jobCancelCount += 1
    totalAutoReruns += 1
    log(`CI 自动重跑 ${req.kind}：已对 run ${req.runId} 执行 gh run rerun --failed（累计自动重跑 ${totalAutoReruns}/${maxAutoReruns}）`)
  }

  /** 返回 null = 不可恢复需停回；{ retry: true } = 已发起重跑或冷却等待中（调用方继续等）。 */
  function recoverRuns(failingRuns) {
    const classified = fetchClassifiedRuns(failingRuns)
    // 任一 run 含真实代码失败 → 直接判失败（不自动 rerun 掩盖）
    if (classified === null || classified.some((c) => c.category === 'code-failure')) return null
    const nowMs = now()
    const requests = []
    for (const c of classified) {
      if (c.runId == null || c.jobs.length === 0) return null
      const plan = planOneRerun(c, nowMs)
      if (plan === null) return null
      if (plan !== 'cooldown') requests.push(plan)
    }
    for (const req of requests) executeOneRerun(req, nowMs)
    return { retry: true, message: `检测到非代码失败的取消类 CI 状态（${classified.map((c) => `${c.runId}:${c.category}`).join(', ')}），已自动重跑/等待状态刷新，继续轮询` }
  }

  function collectCompletedRunDiagnosis(runLike) {
    const detail = fetchRunJobs(runLike?.databaseId, repo, runImpl)
    const classified = detail !== null ? [classifyRunDetail(detail)] : []
    return collectFailureDiagnosis(classified, { repo, logDir, runImpl })
  }

  async function recoverReleaseRun(runLike) {
    if (!runLike || runLike.databaseId == null) return { retry: false }
    const rec = await recoverRuns([{ databaseId: runLike.databaseId }])
    if (rec !== null && rec.retry) return rec
    const diagnosis = collectCompletedRunDiagnosis(runLike)
    return { retry: false, diagnosis }
  }

  return {
    recoverReleaseRun,
    async recoverFailed(failingRuns) {
      const rec = await recoverRuns(failingRuns)
      if (rec !== null && rec.retry) return rec
      // 不可自动恢复：查一次各 run 当前详情分类，有代码失败则采集日志出完整诊断；
      // 若全部只是 infra-cancelled 但超限/查详情失败，也输出能拿到的分类摘要
      const classified = []
      for (const f of failingRuns ?? []) {
        if (f?.databaseId == null) continue
        const detail = fetchRunJobs(f.databaseId, repo, runImpl)
        if (detail !== null) classified.push(classifyRunDetail(detail))
      }
      const diagnosis = collectFailureDiagnosis(classified, { repo, logDir, runImpl })
      return { retry: false, diagnosis }
    },
    collectTimeoutDiagnosis(runs) {
      const failingLike = (runs ?? [])
        .filter((r) => r && norm(r.conclusion) !== 'success' && norm(r.conclusion) !== 'skipped')
        .map((r) => ({ databaseId: r.databaseId }))
      const classified = []
      for (const f of failingLike) {
        const detail = fetchRunJobs(f.databaseId, repo, runImpl)
        if (detail !== null) classified.push(classifyRunDetail(detail))
      }
      return collectFailureDiagnosis(classified, { repo, logDir, runImpl })
    },
  }
}
