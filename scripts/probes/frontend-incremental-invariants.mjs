/**
 * [frontend-incremental T10] 不变量静态扫描 + 多端独立 DeltaBatchCoalescer ack 水位验证。
 *
 * 验收（acceptance.md T10，覆盖 G3；design.md「pi 会话文件写入面」行：本设计不触碰
 * 文件写入面，runtime 对 `agent/sessions` 零写点不变）：
 * - 本次改动新增行对 sessions 写入面零触碰（getSessionsDir / agent/sessions /
 *   sessionsRoot 词零命中）；
 * - runtime 存量 getSessionsDir 触达文件 ⊆ 登记白名单（ADR-0062 合法边界形态 + 只读 +
 *   运维清理；白名单外新文件出现 = 新写入面接入未登记，红）；
 * - 本次改动新增行（剥注释）零 setTimeout( / setInterval( / fs.watch(（ADR-0190 时间
 *   阈值禁令的静态防线；vue watch 响应式订阅与 config.setTimeout 协议字面量不在禁令域）；
 * - 多端独立 ack 水位：两个连接各自持有 ack 水位 / 上一条批锚 / held——A 的 ack 只释放
 *   A，B 未 ack 不被 A 的 ack 放行（ADR-0206 ③ 引导位 + per-connection 簿记）。
 *
 * 结构：主进程做纯静态扫描；coalescer 驱动段经 spawn 自身 + `--import tsx` 在子进程
 * 加载 packages/runtime 的 TS 源（验收命令行恒为 `node scripts/probes/...`，单文件双模式）。
 * 零新增 npm 依赖（仅用仓库已有 tsx）。PASS = 输出 INVARIANTS_OK 且 exit 0。
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

const BASE = '0ba0bf907'
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

if (process.argv.includes('--coalescer-probe')) {
  await runCoalescerProbe()
  process.exit(0)
}

/** 收集本次改动新增行（git diff BASE..HEAD -U0 的 + 行，带文件归属）。 */
function addedLines() {
  const out = execFileSync('git', ['diff', `${BASE}..HEAD`, '-U0'], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
  const lines = []
  let currentFile = ''
  for (const line of out.split('\n')) {
    if (line.startsWith('+++ b/')) currentFile = line.slice(6)
    else if (line.startsWith('+') && !line.startsWith('+++')) {
      lines.push({ file: currentFile, text: line.slice(1) })
    }
  }
  return lines
}

/** 注释行判定（// 与块注释 * 形态；时间禁令扫的是代码形态，注释豁免）。 */
function isCommentLine(text) {
  const trimmed = text.trim()
  return trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')
}

/** runtime 存量 getSessionsDir 触达文件的登记白名单（ADR-0062 合法边界形态登记表）。
 *  新文件出现 = 新写入面接入未登记——先复核语义再登记本表，否则红灯。 */
const SESSIONS_SURFACE_ALLOWLIST = new Set([
  'packages/runtime/src/infra/pi/pi-paths.ts', // SSOT 定义处（getSessionsDir 公式本体）
  'packages/runtime/src/infra/pi/spawn-markers.ts', // 注释提及（无调用）
  'packages/runtime/src/infra/pi/session-file-utils.ts', // 只读扫描（scanPiSessions 列目录）
  'packages/runtime/src/infra/logger.ts', // 注释提及（无调用）
  'packages/runtime/src/services/archive/archive-service.ts', // 用户显式归档搬运（archive 设计 D1）
  'packages/runtime/src/services/usage/usage-stats-service.ts', // 只读统计扫描
  'packages/runtime/src/services/usage/usage-ingest-service.ts', // 只读统计扫描
  'packages/runtime/src/services/startup-background-init.ts', // 残留备份按龄清理（ADR-0190 白名单③）
  'packages/runtime/src/services/reap-orphan-pi.ts', // 注释提及（无调用）
  'packages/runtime/src/services/session/import-service.ts', // 用户显式 session 导入（导入服务）
  'packages/runtime/src/services/session/session-lifecycle.ts', // 删除级联清理 + fork 文件创建（ADR-0062 登记边界形态）
  'packages/runtime/src/infra/pi/session-residue-cleanup.ts', // 残留清理（sessionsDir 参数承接）
])

function staticScans() {
  const added = addedLines()

  // 扫描①：本次改动新增行对 sessions 写入面零触碰
  const sessionsWord = /getSessionsDir|agent\/sessions|sessionsRoot/
  const sessionsHits = added.filter((line) => sessionsWord.test(line.text))
  if (sessionsHits.length > 0) {
    console.error(`SESSIONS_SURFACE_TOUCHED ${sessionsHits.length} added line(s):`)
    for (const hit of sessionsHits.slice(0, 10)) console.error(`  - ${hit.file}: ${hit.text.trim().slice(0, 120)}`)
    process.exit(1)
  }
  console.log('SESSIONS_SURFACE_UNTOUCHED (0 added-line hits)')

  // 扫描②：runtime 存量触达文件 ⊆ 登记白名单（零写点不变的登记表防线）
  const grepOut = execFileSync('grep', [
    '-rl', 'getSessionsDir', 'packages/runtime/src', '--include=*.ts',
  ], { cwd: repoRoot, encoding: 'utf8' })
  const touched = grepOut.split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.includes('__tests__') && !line.endsWith('.test.ts'))
    .sort()
  const unregistered = touched.filter((file) => !SESSIONS_SURFACE_ALLOWLIST.has(file))
  if (unregistered.length > 0) {
    console.error(`SESSIONS_SURFACE_UNREGISTERED ${unregistered.length} file(s) — 先复核写点语义并登记 SESSIONS_SURFACE_ALLOWLIST:`)
    for (const file of unregistered) console.error(`  - ${file}`)
    process.exit(1)
  }
  console.log(`SESSIONS_SURFACE_ALLOWLIST_OK (${touched.length} known files)`)

  // 扫描③：本次改动新增行（剥注释）零定时器 / 文件监听（ADR-0190 静态防线）
  const timerWord = /\bsetTimeout\s*\(|\bsetInterval\s*\(|fs\.watch\s*\(|\bwatchFile\s*\(|fs\.promises\.watch\s*\(/
  const timerHits = added.filter((line) => !isCommentLine(line.text) && timerWord.test(line.text))
  if (timerHits.length > 0) {
    console.error(`TIMER_WATCH_ADDED ${timerHits.length} added code line(s):`)
    for (const hit of timerHits.slice(0, 10)) console.error(`  - ${hit.file}: ${hit.text.trim().slice(0, 120)}`)
    process.exit(1)
  }
  console.log('TIMER_WATCH_FREE (0 added code-line hits)')
}

/** 多端独立 ack 水位：两个连接各自持有 ack 水位 / 批锚 / held，互不串（子进程 tsx 模式）。 */
async function runCoalescerProbe() {
  const { DeltaBatchCoalescer } = await import('../../packages/runtime/src/services/message-bus/delta-batch-coalescer.ts')

  const SID = 's-coalesce'
  const ws1 = { name: 'ws1' }
  const ws2 = { name: 'ws2' }
  let seq = 0
  /** @type {Map<object, string[]>} */
  const sent = new Map([[ws1, []], [ws2, []]])
  const host = {
    sendTo: (_sid, client, frame) => { sent.get(client)?.push(frame.type) },
    broadcast: () => { throw new Error('双连接在途时不得退回全量广播') },
    broadcastSelective: () => { throw new Error('本场景无 body 订阅，不应走 selective') },
    observe: () => {},
    subscribersOf: () => [ws1, ws2],
    seqOf: () => { seq += 1; return seq },
  }
  const coalescer = new DeltaBatchCoalescer(host)
  const drainMicrotasks = async () => { await Promise.resolve(); await Promise.resolve() }

  // ① offer → 拍尾 flush：双连接从未 ack（引导位）→ 各自扣留，零出站
  coalescer.offer(SID, { key: 'k', contentIndex: 0, type: 'text', from: 0, text: 'batch-1' })
  await drainMicrotasks()
  if (sent.get(ws1).length !== 0 || sent.get(ws2).length !== 0) {
    console.error(`COALESCER_FAIL 未 ack 连接应扣留（ws1=${sent.get(ws1).length} ws2=${sent.get(ws2).length}）`)
    process.exit(1)
  }

  // ② 仅 ws1 ack 水位 1 → 只放行 ws1 的 held；ws2 不被 A 的 ack 放行
  coalescer.acknowledge(SID, 1, ws1)
  if (sent.get(ws1).length !== 1 || sent.get(ws2).length !== 0) {
    console.error(`COALESCER_FAIL A 的 ack 只释放 A（ws1=${sent.get(ws1).length} ws2=${sent.get(ws2).length}）`)
    process.exit(1)
  }

  // ③ 新批：ws1 已证明在跟（水位 ≥ 上一条批锚）→ 直接收；ws2 仍扣留
  coalescer.offer(SID, { key: 'k', contentIndex: 0, type: 'text', from: 7, text: 'batch-2' })
  await drainMicrotasks()
  if (sent.get(ws1).length !== 2 || sent.get(ws2).length !== 0) {
    console.error(`COALESCER_FAIL 新批应按各自水位分流（ws1=${sent.get(ws1).length} ws2=${sent.get(ws2).length}）`)
    process.exit(1)
  }

  // ④ ws2 ack 水位 2 → 只放行 ws2 自己的 held；ws1 出站序列不受影响
  coalescer.acknowledge(SID, 2, ws2)
  if (sent.get(ws1).length !== 2 || sent.get(ws2).length !== 1) {
    console.error(`COALESCER_FAIL B 的 ack 只释放 B（ws1=${sent.get(ws1).length} ws2=${sent.get(ws2).length}）`)
    process.exit(1)
  }

  console.log(`COALESCER_PER_CLIENT ws1=${sent.get(ws1).length} ws2=${sent.get(ws2).length} seq=${seq}`)
  console.log('COALESCER_OK')
}

staticScans()

const subprocess = spawnSync(
  process.execPath,
  ['--import', 'tsx', fileURLToPath(import.meta.url), '--coalescer-probe'],
  { cwd: repoRoot, encoding: 'utf8' },
)
process.stdout.write(subprocess.stdout ?? '')
if (subprocess.stderr) process.stderr.write(subprocess.stderr)
if (subprocess.status !== 0 || !(subprocess.stdout ?? '').includes('COALESCER_OK')) {
  console.error(`INVARIANTS_FAIL coalescer probe exit=${subprocess.status} ${subprocess.error?.message ?? ''}`)
  process.exit(1)
}
console.log('INVARIANTS_OK')
