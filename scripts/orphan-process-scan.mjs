#!/usr/bin/env node
/**
 * orphan-process-scan.mjs — taiji 域孤儿进程检测网（默认只报不杀，--kill 显式授权才清理）。
 *
 * 背景：2026-12-08 单日人工清理了 54 个遗留进程（3 棵 dev 验证实例树、vite 孤儿、
 * 测试探针残留）。根因 = dev 验证 / 测试会话异常中断后，子进程树不随发起者退出而
 * 退出，只能靠人记住去查。本脚本把「有没有孤儿」变成一条机器判定，作为两个流程的
 * 硬保证挂载点（均为「发现即清理，残留阻断流程」语义）：
 *   1. dev-merge.sh cleanup 前置闸（闸 5，占用预检后、rm -rf 前）：scan → --kill →
 *      复扫，残留 die（worktree 未删，可安全重跑）
 *   2. pr-lifecycle workflow step 10「orphan-sweep」（final-gates 后）：同构三步，
 *      残留 fail（PR 交付失败，处置后重跑）；扫描器缺失走 skippedSteps 披露跳过
 *
 * 判定语义（已定稿，勿在本脚本内重新设计）：
 *
 * 采集 = `ps -eo pid,ppid,pgid,lstart,command` 全表快照。
 *
 * 域筛选：command 命中任一 → `/tai-ji-workspace/`、`/.taiji/`、`/.taiji-dev/`、
 * `/TaiJi\.app/`、`/runtime-cache/pi-/`。这组检查串是对齐磁盘事实的功能性检测串
 * （AGENTS.md「本机目录不入仓库」条目的登记例外类别），不是硬编码路径引用——运行时
 * 数据目录用 homedir() 动态推导（见 PI_HOLDER_PATH）。
 *
 * 在册排除集（豁免，不报）= prod 健康树：读 ~/.taiji/run/pi-holder.json 的
 * holderPid / mainPid / instances[].pid，再加这些 pid 的全部后代（沿 ppid 闭包收集）。
 * JSON 读不到 / 解析失败 → 在册集为空 + stderr 一行警告，继续扫（保守降级：prod pi
 * runtime 的父进程此时仍活着，不会因在册集缺失而误报）。
 *
 * PPID=1 形态白名单（豁免）：
 *   - command 含 `chrome_crashpad_handler`——Electron crashpad 由 launchd 管理，
 *     PPID=1 是常态，prod / dev 都豁免；
 *   - command 匹配 `/TaiJi\.app\/Contents\/MacOS\/TaiJi( |$)/`——GUI 主进程（含
 *     pi-holder / runtime 的可执行体形态），正常时也在在册集，此条是双保险。
 *
 * 孤儿判定：域内进程 p 满足
 *   (p.ppid === 1 或 p.ppid 不在全量活 pid 集)
 *   且 p.pid 不在在册排除集
 *   且不命中 PPID=1 形态白名单。
 * 孤儿根的全部后代一并列入（同一棵弃管树的成员，其直接父进程还活着不改变树已弃管
 * 的事实——历史上 54 个清理对象正是按树处置的）；后代中若有个体同时命中在册排除集
 * 则豁免该个体。域外进程永不入列。
 *
 * 退出码（--kill 按清理结果判，其余按扫描结果判）：
 *   0 = 未发现孤儿（或 --kill 后全部退出）
 *   1 = 发现孤儿（人读与 --json 同口径；--kill 模式 = 有残留，残留清单进 stderr）
 *   2 = 用法错误 / ps 采集失败（工具错误）
 *   人读模式有孤儿同样 exit 1：dev-merge 前置闸与 pr-lifecycle orphan-sweep 均按
 *   「非零退出 → 进清理分支」消费，若人读模式恒 0 两处挂载将永不触发，契约同口径。
 *
 * 结构：判定核心全拆纯函数（parsePsLines / buildDescendants / parsePiHolderRegistry /
 * classifyOrphans / formatHumanReport），单测经注入 ps 文本测判定矩阵
 *（scripts/__tests__/orphan-process-scan.test.mjs）；ps 调用与 --kill 进程处置在薄壳层。
 *
 * 用法：
 *   node scripts/orphan-process-scan.mjs          # 人读报告；有孤儿 exit 1
 *   node scripts/orphan-process-scan.mjs --json   # 机器读 JSON；有孤儿 exit 1
 *   node scripts/orphan-process-scan.mjs --kill   # SIGTERM → 轮询 5s → 残留 SIGKILL → 逐进程终态
 */
import { spawnSync } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const PS_ARGS = ['-eo', 'pid,ppid,pgid,lstart,command']
const COMMAND_TRUNCATE_LEN = 140
const PID_PREFIX_WIDTH = { pid: 7, ppid: 7, pgid: 7, lstart: 24 }
const KILL_TERM_TOTAL_MS = 5_000
const KILL_TERM_POLL_MS = 500
const KILL_KILL_TOTAL_MS = 2_000
const KILL_KILL_POLL_MS = 250

export const PI_HOLDER_PATH = join(homedir(), '.taiji', 'run', 'pi-holder.json')

// 域筛选（功能性检测串，见头注释「域筛选」段的登记例外说明）
const DOMAIN_PATTERNS = [
  /\/tai-ji-workspace\//,
  /\/\.taiji\//,
  /\/\.taiji-dev\//,
  /\/TaiJi\.app\//,
  /\/runtime-cache\/pi-/,
]

const CRASHPAD_MARKER = 'chrome_crashpad_handler'
const GUI_MAIN_RE = /\/TaiJi\.app\/Contents\/MacOS\/TaiJi( |$)/

/** ps 全表文本 → 进程行数组；表头与畸形行（首 token 非正整数）静默跳过。 */
export function parsePsLines(text) {
  const procs = []
  for (const line of String(text).split('\n')) {
    const tokens = line.trim().split(/\s+/)
    if (tokens.length < 4 || !/^\d+$/.test(tokens[0])) continue
    const pid = Number(tokens[0])
    const ppid = Number(tokens[1])
    const pgid = Number(tokens[2])
    const lstart = tokens.slice(3, 8).join(' ')
    const command = tokens.slice(8).join(' ')
    procs.push({ pid, ppid, pgid, lstart, command })
  }
  return procs
}

export function isInDomain(command) {
  return DOMAIN_PATTERNS.some((re) => re.test(command))
}

/**
 * pi-holder.json 原文 → 在册种子 pid 集 { holderPid, mainPid, seedPids }；
 * 解析失败返回 null（调用方负责降级警告）。字段缺失 / 非法值按缺席处理，
 * attached:false 的 instance 条目本就无 pid 字段，同样缺席。
 */
export function parsePiHolderRegistry(rawText) {
  if (typeof rawText !== 'string') return null
  let data
  try {
    data = JSON.parse(rawText)
  } catch {
    return null
  }
  if (data === null || typeof data !== 'object') return null
  const toPid = (v) => (Number.isInteger(v) && v > 0 ? v : undefined)
  const instancePids = Array.isArray(data.instances)
    ? data.instances.map((e) => (e !== null && typeof e === 'object' ? toPid(e.pid) : undefined)).filter((v) => v !== undefined)
    : []
  return {
    holderPid: toPid(data.holderPid),
    mainPid: toPid(data.mainPid),
    seedPids: [toPid(data.holderPid), toPid(data.mainPid), ...instancePids].filter((v) => v !== undefined),
  }
}

/** seeds 及其全部后代（沿 ppid 闭包，BFS；快照内成环由 visited 集合截断）。 */
export function buildDescendants(seedPids, procs) {
  const childrenByPpid = new Map()
  for (const p of procs) {
    const list = childrenByPpid.get(p.ppid)
    if (list) list.push(p.pid)
    else childrenByPpid.set(p.ppid, [p.pid])
  }
  const result = new Set()
  const queue = []
  for (const pid of seedPids) {
    if (Number.isInteger(pid) && pid > 0 && !result.has(pid)) {
      result.add(pid)
      queue.push(pid)
    }
  }
  while (queue.length > 0) {
    const pid = queue.pop()
    for (const child of childrenByPpid.get(pid) ?? []) {
      if (!result.has(child)) {
        result.add(child)
        queue.push(child)
      }
    }
  }
  return result
}

export function isPpid1ShapeWhitelisted(p) {
  return p.command.includes(CRASHPAD_MARKER) || GUI_MAIN_RE.test(p.command)
}

/**
 * 判定核心（纯函数）。registry = parsePiHolderRegistry 的返回值或 null（降级）。
 * 返回 { orphans, scannedCount, domainCount }；scannedCount = ps 全表行数（扫描全集），
 * domainCount = 域内进程数。orphans 元素含 orphanRoot 标记（true = 判定式命中的根，
 * false = 弃管树后代连带列入）。
 */
export function classifyOrphans({ procs, registry }) {
  const livePids = new Set(procs.map((p) => p.pid))
  const protectedSet = buildDescendants(registry ? registry.seedPids : [], procs)
  const orphanRoots = procs.filter(
    (p) =>
      isInDomain(p.command) &&
      (p.ppid === 1 || !livePids.has(p.ppid)) &&
      !protectedSet.has(p.pid) &&
      !isPpid1ShapeWhitelisted(p),
  )
  const treePids = buildDescendants(orphanRoots.map((p) => p.pid), procs)
  const orphans = procs
    .filter((p) => treePids.has(p.pid) && !protectedSet.has(p.pid))
    .map((p) => ({ ...p, orphanRoot: orphanRoots.some((root) => root.pid === p.pid) }))
  return { orphans, scannedCount: procs.length, domainCount: procs.filter((p) => isInDomain(p.command)).length }
}

export function formatHumanReport({ orphans }) {
  if (orphans.length === 0) return '未发现孤儿进程'
  const lines = [
    `${'PID'.padStart(PID_PREFIX_WIDTH.pid)}  ${'PPID'.padStart(PID_PREFIX_WIDTH.ppid)}  ${'PGID'.padStart(PID_PREFIX_WIDTH.pgid)}  ${'lstart'.padEnd(PID_PREFIX_WIDTH.lstart)}  command`,
  ]
  for (const p of orphans) {
    lines.push(
      `${String(p.pid).padStart(PID_PREFIX_WIDTH.pid)}  ${String(p.ppid).padStart(PID_PREFIX_WIDTH.ppid)}  ${String(p.pgid).padStart(PID_PREFIX_WIDTH.pgid)}  ${p.lstart.padEnd(PID_PREFIX_WIDTH.lstart)}  ${p.command.slice(0, COMMAND_TRUNCATE_LEN)}`,
    )
  }
  lines.push(`发现 ${String(orphans.length)} 个孤儿进程`)
  return lines.join('\n')
}

export function parseArgs(argv) {
  const args = { json: false, kill: false }
  for (const a of argv) {
    if (a === '--json') args.json = true
    else if (a === '--kill') args.kill = true
    else if (a === '-h' || a === '--help') args.help = true
    else return { error: `未知参数 ${a}（合法：--json / --kill / -h）` }
  }
  return { args }
}

function scanProcesses(deps = {}) {
  if (typeof deps.psOutput === 'string') return { procs: parsePsLines(deps.psOutput) }
  const res = spawnSync('ps', PS_ARGS, { encoding: 'utf8' })
  if (res.error || res.status !== 0) {
    return { error: `ps 采集失败：${res.error?.message ?? res.stderr ?? `exit ${String(res.status)}`}` }
  }
  return { procs: parsePsLines(res.stdout) }
}

function readRegistry(io) {
  let raw
  try {
    raw = readFileSync(PI_HOLDER_PATH, 'utf8')
  } catch {
    io.warn(`WARN: 在册集读取失败（${PI_HOLDER_PATH}），按空在册集继续扫（保守降级）`)
    return null
  }
  const registry = parsePiHolderRegistry(raw)
  if (!registry) io.warn(`WARN: 在册集解析失败（${PI_HOLDER_PATH}），按空在册集继续扫（保守降级）`)
  return registry
}

function isAlive(pid) {
  const res = spawnSync('ps', ['-p', String(pid), '-o', 'pid='], { encoding: 'utf8' })
  return res.status === 0 && String(res.stdout).trim() !== ''
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function pollUntilGone(pids, totalMs, intervalMs) {
  const deadline = Date.now() + totalMs
  let remaining = pids.filter((pid) => isAlive(pid))
  while (remaining.length > 0 && Date.now() < deadline) {
    await sleep(intervalMs)
    remaining = remaining.filter((pid) => isAlive(pid))
  }
  return remaining
}

/**
 * --kill 处置（薄壳层；单测矩阵不覆盖真进程）。逐个 SIGTERM → 轮询 5s → 残留
 * SIGKILL → 短轮询 → 逐进程终态。返回 exit code（0 全部退出 / 1 有残留）。
 */
async function killOrphans(orphans, io) {
  for (const p of orphans) {
    try {
      process.kill(p.pid, 'SIGTERM')
    } catch {
      /* ESRCH = 已退出，终态轮询自会确认 */
    }
  }
  let survivors = await pollUntilGone(orphans.map((p) => p.pid), KILL_TERM_TOTAL_MS, KILL_TERM_POLL_MS)
  if (survivors.length > 0) {
    io.warn(`SIGTERM 后仍存活 ${String(survivors.length)} 个，升级 SIGKILL：${survivors.join(' ')}`)
    for (const pid of survivors) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        /* 同上，终态轮询确认 */
      }
    }
    survivors = await pollUntilGone(survivors, KILL_KILL_TOTAL_MS, KILL_KILL_POLL_MS)
  }
  for (const p of orphans) {
    io.log(`${String(p.pid).padStart(7)}  ${survivors.includes(p.pid) ? 'survived' : 'exited'}  ${p.command.slice(0, COMMAND_TRUNCATE_LEN)}`)
  }
  if (survivors.length > 0) {
    io.error(`残留 ${String(survivors.length)} 个进程 SIGKILL 后仍存活（需人工核实）：${survivors.join(' ')}`)
    return 1
  }
  return 0
}

export async function runCli(argv, deps = {}, io = { log: console.log, warn: console.warn, error: console.error }) {
  const { error, args } = parseArgs(argv)
  if (error || args.help) {
    io.error(`用法：node scripts/orphan-process-scan.mjs [--json] [--kill]${error ? `\n${error}` : ''}`)
    return 2
  }
  const scan = scanProcesses(deps)
  if (scan.error) {
    io.error(`[orphan-process-scan] ${scan.error}`)
    return 2
  }
  const registry = readRegistry(io)
  const result = classifyOrphans({ procs: scan.procs, registry })
  if (args.kill) {
    if (result.orphans.length === 0) {
      io.log('未发现孤儿进程，无事可清理')
      return 0
    }
    io.log(formatHumanReport(result))
    return killOrphans(result.orphans, io)
  }
  if (args.json) {
    io.log(
      JSON.stringify({
        orphans: result.orphans.map(({ pid, ppid, pgid, lstart, command, orphanRoot }) => ({ pid, ppid, pgid, lstart, command, orphanRoot })),
        scannedCount: result.scannedCount,
        generatedAt: new Date().toISOString(),
      }),
    )
  } else {
    io.log(formatHumanReport(result))
  }
  return result.orphans.length === 0 ? 0 : 1
}

const invokedDirectly = (() => {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
})()

if (invokedDirectly) {
  runCli(process.argv.slice(2)).then((code) => process.exit(code))
}
