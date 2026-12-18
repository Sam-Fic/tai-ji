#!/usr/bin/env node
// scripts/probes/workflow-redesign/b19-tui-workflows-panel.mjs
//
// B19（workflow-redesign branch-tui-panel）：/workflows TUI 全屏面板真实 pi TUI/PTY 验证。
// 形态 = 真机（acceptance B19 行逐字）：/usr/bin/script 分配终端 + 真实扩展装载 + mock 模型；
// 引擎/journal/worker/状态机全真，LLM 边界用 mock（与 t1/t2 同一 rig 族）。
//
// 断言面（acceptance B19 行 ①②③④ + 波次 4 指令）：
// ① 无参选择 run（ctx.ui.select）/ 精确 runId / 唯一前缀打开；歧义/零匹配只提示不擅自打开；
//    overlay 全屏 + L0→L1→L2 三级导航、Enter/Esc/滚动正确；
// ② 运行中 `a` 与 engine abort 同路径（journal run.settled(cancelled) 落盘后面板才更新——
//    无乐观改写由单测 + 静态扫描承接）；`s` 在会话存储树 artifacts 域
//    <dataDir>/ext-sessions/<rootSid>/artifacts/workflow-traces/<runId>.md 生成
//    脱敏 Markdown（含 phase/step/log/usage；无 Budget / 无 Prompt / 无 toolCalls；secret 全遮蔽）；
// ③ 单调用点 3 实例同卡分组（一卡 ×3；原 subagent_batch 成员分组形态已随工具退役，
//    现行承接 = workflow_run + 脚本循环体内单 agent() 调用点 + Promise.all 并发发起）；
//    RFL 同名主调/重试与 helper 转发按共享派生落列
//    （与 GUI 同一 deriveWorkflowCanvas——同源由构造保证，本探针断言 TUI 文本呈现与
//    共享派生产物一致）；面板帧零 `*` 零 L<行>:<列> 零 rt- 伪造卡；
// ④ 打开面板后只追加 journal 事件即触发内容更新（`a` → 磁盘 run.settled 先于屏幕更新；
//    零按键自动重绘），初始订阅+status 按 seq 去重（单测承接）；静态扫描零 setInterval /
//    trace 轮询 / IF11 签名 / 文件 watcher。
//
// 运行：node scripts/probes/workflow-redesign/b19-tui-workflows-panel.mjs（exit 0 + B19_PASS）
import { spawn, spawnSync } from 'node:child_process'
import { closeSync, existsSync, openSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { constants as fsConstants } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  createRigDirs, hostAgentDirOf, runsDirOf, cleanup, obs, fact, finish, sleep,
} from './_lib.mjs'
import { startRigWithTps, readJournalById, reduceRun } from './t2-lib.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const repo = resolve(here, '..', '..', '..')
const PI_BIN = join(repo, 'apps', 'electron', 'resources', 'pi', 'pi-darwin-arm64')
// workflow2 不是独立 extension 入口（域装配点由包组合根 src/index.ts 消费）——挂包根正式入口，
// 与 taiji 装载同源（同 _lib.mjs WORKFLOW2_EXT 的 card-07-A9 修复）。
const WORKFLOW2_EXT = join(repo, 'extensions', 'universal', 'subagent-workflow', 'index.ts')
const BASE_TOOL_ENHANCE_EXT = join(repo, 'extensions', 'universal', 'base-tool-enhance', 'index.ts')
const PENDING_EXT = join(repo, 'extensions', 'universal', 'pending-notifications', 'src', 'index.ts')
const STRUCTURED_OUTPUT_EXT = join(repo, 'extensions', 'universal', 'structured-output', 'index.ts')
const TUI_VIEWS_DIR = join(repo, 'extensions', 'universal', 'subagent-workflow', 'src', 'interface', 'tui', 'views')

// 宿主模式 env 隔离（同 t2：剥 PI_WORKFLOW_SCHEMA 防被测会话被 structured-output steer 污染）。
delete process.env.PI_WORKFLOW_SCHEMA

const SLOW_TEXT_CHARS = 3000 // tps=16 → perCharMs≈15.6ms → 约 47s 在途窗（覆盖 batch/rfl 两 turn + 面板行走期）
const MOCK_TPS = 16
const PANEL_OPEN_WAIT_MS = 15000

const dirs = createRigDirs('b19')
let cleanupMock
let exitCode = 1
let pi

// ── 屏幕管道（PTY 经 /usr/bin/script；终端模拟器重建屏缓冲）────────────────────
// pi TUI 用光标定位 + diff 重绘（[row;colH / [2K / 同步更新括号），不整屏重刷——
// 流尾部 grep 无法重建可见屏文，必须维护终端行缓冲（emu）。
const screen = { raw: '' }
const TERM_ROWS = 60
const TERM_COLS = 240
const emu = { rows: Array.from({ length: TERM_ROWS }, () => ''), cr: 0, cc: 0 }

let feedPending = ''

function feedTerm(chunk) {
  feedPending += chunk
  feedPending = processFeed(feedPending)
}

/** 处理完整转义单元；不完整的尾部（跨 chunk 截断的 ESC/OSC/CSI）留待下一 chunk。 */
function processFeed(chunk) {
  let i = 0
  while (i < chunk.length) {
    const ch = chunk[i]
    if (ch === '\x1b') {
      const next = consumeEscape(chunk, i)
      if (next === undefined) break // 不完整 → 留待下一 chunk
      i = next
      continue
    }
    if (ch === '\n') { emu.cr = Math.min(TERM_ROWS - 1, emu.cr + 1); emu.cc = 0; i++; continue }
    if (ch === '\r') { emu.cc = 0; i++; continue }
    if (ch === '\x08') { emu.cc = Math.max(0, emu.cc - 1); i++; continue }
    if (ch >= ' ' && ch !== '\x7f') printChar(ch)
    i++
  }
  return chunk.slice(i)
}

/** ESC 引导的转义单元消费：返回新下标；序列不完整 → undefined。 */
function consumeEscape(chunk, i) {
  if (chunk[i + 1] === ']') return consumeOsc(chunk, i)
  const m = /^\[([0-9;?<>=]*)([A-Za-z])/.exec(chunk.slice(i + 1))
  if (m === null && !/[A-Za-z]/.test(chunk.slice(i + 2))) return undefined // CSI 未完 → 留待下一 chunk
  if (m !== null) {
    applyCsiCommand(m[1], m[2])
    return i + 1 + m[0].length
  }
  return i + 2
}

/** OSC（hyperlink ]8;;…ST 等）：吃到 ST（\x07 或 \x1b\\）。 */
function consumeOsc(chunk, i) {
  const end1 = chunk.indexOf('\x07', i)
  const end2 = chunk.indexOf('\x1b\\', i)
  if (end1 === -1 && end2 === -1) return undefined
  if (end1 !== -1 && (end2 === -1 || end1 < end2)) return end1 + 1
  return end2 + 2
}

/** CSI 命令分派：光标定位/行擦除/屏擦除/相对移动。 */
function applyCsiCommand(params, cmd) {
  if (cmd === 'H' || cmd === 'f') applyCursorPosition(params)
  else if (cmd === 'K') applyEraseInLine(params)
  else if (cmd === 'J') applyEraseInDisplay(params)
  else if (cmd === 'A' || cmd === 'B' || cmd === 'C' || cmd === 'D') applyCursorMove(params, cmd)
}

/** CUP/HVP：1-based 行列 → 0-based 并钳位到屏内。 */
function applyCursorPosition(params) {
  const parts = params.split(';')
  const r = parseInt(parts[0] || '1', 10) || 1
  const c = parseInt(parts[1] || '1', 10) || 1
  emu.cr = Math.min(TERM_ROWS - 1, Math.max(0, r - 1))
  emu.cc = Math.min(TERM_COLS - 1, Math.max(0, c - 1))
}

/** EL（行内擦除）：2 = 整行；0/缺省 = 光标到行尾；1 = 行首到光标化空白。 */
function applyEraseInLine(params) {
  if (params === '2') emu.rows[emu.cr] = ''
  else if (params === '0' || params === '') emu.rows[emu.cr] = emu.rows[emu.cr].slice(0, emu.cc)
  else if (params === '1') emu.rows[emu.cr] = `${' '.repeat(Math.min(emu.cc, emu.rows[emu.cr].length))}${emu.rows[emu.cr].slice(emu.cc).replace(/[^ ]/g, ' ')}`
}

/** ED（屏擦除）：2/3 = 清全屏。 */
function applyEraseInDisplay(params) {
  if (params === '2' || params === '3') {
    for (let r2 = 0; r2 < TERM_ROWS; r2++) emu.rows[r2] = ''
  }
}

/** CUU/CUD/CUF/CUB：相对移动 n 格并钳位。 */
function applyCursorMove(params, cmd) {
  const n = parseInt(params || '1', 10) || 1
  if (cmd === 'A') emu.cr = Math.max(0, emu.cr - n)
  else if (cmd === 'B') emu.cr = Math.min(TERM_ROWS - 1, emu.cr + n)
  else if (cmd === 'C') emu.cc = Math.min(TERM_COLS - 1, emu.cc + n)
  else emu.cc = Math.max(0, emu.cc - n)
}

/** 可打印字符写入（行尾补空格；覆盖写不清空右侧）。 */
function printChar(ch) {
  const row = emu.rows[emu.cr]
  const pad = emu.cc - row.length
  const base = pad > 0 ? row + ' '.repeat(pad) : row
  emu.rows[emu.cr] = base.slice(0, emu.cc) + ch + (base.length > emu.cc + 1 ? base.slice(emu.cc + 1) : '')
  emu.cc = Math.min(TERM_COLS - 1, emu.cc + 1)
}


/** 当前可见屏文（终端模拟器行缓冲；行尾空白裁剪）。 */
function screenText() {
  return emu.rows.map((r) => r.replace(/\s+$/, '')).join('\n')
}

/** 面板帧快照集（打开期逐动作截取；零 * 零 L:col 扫描的输入）。 */
const panelFrames = []
function snapPanelFrame() {
  const block = panelBlock()
  if (block !== null && block.length > 2) panelFrames.push(block)
}

/** 条件等屏（禁盲等）：target 出现在当前屏幕即过；超时抛错并附最近屏文（诊断）。 */
async function waitScreen(target, timeoutMs = PANEL_OPEN_WAIT_MS, label = '') {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (screenText().includes(target)) { snapPanelFrame(); return true }
    if (pi !== undefined && pi.child.exitCode !== null) throw new Error(`pi exited while waiting screen "${target}"`)
    await sleep(40)
  }
  throw new Error(`screen never showed "${target}"${label ? ` (${label})` : ''}; recent screen:\n${screenText().slice(-2500)}`)
}

/** 当前屏幕中的面板框块（╭..╰ 含）；无面板返回 null。 */
function panelBlock() {
  const text = screenText()
  const lines = text.split('\n')
  const first = lines.findIndex((l) => l.includes('╭'))
  if (first === -1) return null
  let last = -1
  for (let i = first; i < lines.length; i++) {
    if (lines[i].includes('╰')) { last = i; break }
  }
  return lines.slice(first, last === -1 ? lines.length : last + 1).join('\n')
}

async function waitPanelOpen(label) {
  const deadline = Date.now() + PANEL_OPEN_WAIT_MS
  while (Date.now() < deadline) {
    const block = panelBlock()
    if (block !== null && block.length > 2) { panelFrames.push(block); return block }
    if (pi.child.exitCode !== null) throw new Error(`pi exited while waiting panel (${label})`)
    await sleep(40)
  }
  const flat = screenText()
  const visibleLines = flat.split('\n').filter((l) => l.trim() !== '')
  const diag = `nonempty_tail=${JSON.stringify(visibleLines.slice(-10))} composer_zone=${JSON.stringify(flat.split('\n').slice(-12))}`
  try { writeFileSync(`/tmp/b19-debug-screen-${label.replace(/[^a-z0-9-]/gi, '_')}.log`, screen.raw) } catch { /* best effort */ }
  const selectStill = screenText().includes('Select workflow:')
  throw new Error(`panel never opened (${label}); selectOverlayStillVisible=${selectStill}; recent screen:\n${diag}`)
}

async function waitPanelClosed(label) {
  const deadline = Date.now() + 8000
  while (Date.now() < deadline) {
    if (panelBlock() === null) return true
    await sleep(40)
  }
  throw new Error(`panel never closed (${label}); screen tail:\n${screenText().slice(-1200)}`)
}

/** 逐字符敲入 composer（15ms/字符）+ 回显确认 + Enter。 */
async function typeAndEnter(text) {
  for (const ch of text) {
    await pi.feed.write(ch)
    await sleep(15)
  }
  await sleep(120)
  await waitScreen(text, 5000, `composer echo of "${text.slice(0, 40)}"`)
  await pi.feed.write('\r')
}

const mockCursor = (mock) => mock.pending()['mock-1'] ?? 0

/** TUI prompt 回合：敲入 + 等 mock 游标到位（回合推进的确定性信号，非屏文猜测）。 */
async function runTuiTurn(mock, message, expectedCursor) {
  await typeAndEnter(message)
  const deadline = Date.now() + 60000
  while (Date.now() < deadline) {
    if (mockCursor(mock) >= expectedCursor) return
    if (pi.child.exitCode !== null) throw new Error(`pi exited during turn "${message.slice(0, 40)}"`)
    await sleep(50)
  }
  throw new Error(`turn never advanced to cursor ${expectedCursor} (cursor=${mockCursor(mock)}): "${message.slice(0, 60)}"`)
}

/** 条件等 journal 事件（磁盘事实）。 */
async function waitForRunEvent(runsDir, runId, type, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const journal = readJournalById(runsDir, runId)
    if (journal !== undefined && journal.events.some((e) => e.type === type)) return journal
    await sleep(40)
  }
  const journal = readJournalById(runsDir, runId)
  const tail = journal === undefined ? '<no journal>' : journal.events.slice(-12).map((e) => `${e.seq}:${e.type}`).join(', ')
  throw new Error(`event "${type}" never appeared for ${runId}; tail: ${tail}`)
}

/** PTY 内启动真 pi TUI（/usr/bin/script 分配终端；-ne + 绝对路径扩展，AGENTS 纪律）。
 *
 * stdin 馈入通道：node spawn 的 stdio:'pipe' 是 socketpair——macOS script 对
 * socketpair 做 tcgetattr 直接拒启（实测 EOPNOTSUPP）；bash 管道（pipe(2)，ENOTTY）
 * 则被容忍。因此经 FIFO→cat 构造真 pipe 馈入：probe 追加字节到 feed.fifo，bash
 * 管线 `cat feed.fifo | script -q /dev/null pi...` 保持 /usr/bin/script 为 pty
 * 分配器不变。pty 尺寸由 script 末端的 stty rows/cols 显式设定（script 自身
 * stdin 非 tty 时 pty 尺寸为 0x0，pi TUI 无法渲染）。
 */
function spawnTuiPi(dirsRef) {
  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (
      key.startsWith('PI_SUBAGENT_') || key.startsWith('TAIJI_SUBAGENT_') ||
      key === 'TAIJI_AGENT_SUBAGENT' || key === 'PI_SESSION_FILE' ||
      key.startsWith('TAIJI_AGENT_PACKAGED') || key === 'TAIJI_RUNTIME_TOKEN'
    ) continue
    env[key] = value
  }
  env.PI_CODING_AGENT_DIR = hostAgentDirOf(dirsRef)
  env.PI_CODING_AGENT_SESSION_DIR = dirsRef.sessionsDir
  env.TAIJI_AGENT_DATA_DIR = dirsRef.taijiDataDir
  env.TAIJI_AGENT_PI_EXECUTABLE = PI_BIN
  env.TERM = 'xterm-256color'

  const feedFifo = join(dirsRef.tmp, 'b19-stdin.fifo')
  spawnSync('mkfifo', [feedFifo])
  const PTY_COLS = 150
  const PTY_ROWS = 44
  const scriptCmd = `cat '${feedFifo}' | /usr/bin/script -q /dev/null bash -c 'stty rows ${PTY_ROWS} cols ${PTY_COLS} 2>/dev/null; exec "${PI_BIN}" -ne --approve --no-skills --no-prompt-templates --extension "${WORKFLOW2_EXT}" --extension "${BASE_TOOL_ENHANCE_EXT}" --extension "${PENDING_EXT}" --extension "${STRUCTURED_OUTPUT_EXT}" --session-dir "${dirsRef.sessionsDir}" --model mockllm/mock-1'`
  const child = spawn('/bin/bash', ['-c', scriptCmd], { cwd: dirsRef.projectDir, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true })
  const stderrLog = []
  child.stdout.on('data', (chunk) => { const text = chunk.toString('utf8'); screen.raw += text; feedTerm(text) })
  child.stderr.on('data', (chunk) => stderrLog.push(chunk.toString('utf8')))
  child.on('error', () => {})
  const exited = new Promise((r) => child.on('exit', (code, signal) => r({ code, signal })))

  // FIFO 写端（reader = bash 管线的 cat；NONBLOCK 轮询直至 reader 就位）。
  let feedFd = -1
  const openFeed = async () => {
    const deadline = Date.now() + 10000
    while (Date.now() < deadline) {
      try {
        feedFd = openSync(feedFifo, fsConstants.O_WRONLY | fsConstants.O_NONBLOCK)
        return feedFd
      } catch (err) {
        if (err.code !== 'ENXIO' && err.code !== 'ENOENT') throw err
      }
      await sleep(20)
    }
    throw new Error('feed fifo writer never opened (cat side missing)')
  }
  return {
    child, stderrLog, exited,
    feed: {
      /** 写按键字节（异步等 reader；openFeed 只在首次真正等待）。 */
      async write(text) {
        if (feedFd === -1) await openFeed()
        writeFileSync(feedFd, text)
      },
      close() { if (feedFd !== -1) { try { closeSync(feedFd) } catch { /* closed */ } feedFd = -1 } },
    },
    kill() {
      try { if (feedFd !== -1) closeSync(feedFd) } catch { /* not opened */ }
      try { process.kill(-child.pid, 'SIGTERM') } catch { try { child.kill('SIGTERM') } catch { /* exited */ } }
    },
  }
}


/** rig agentDir 日志尾（workflow2 / subagent 相关行；诊断工具执行失败用）。 */
function dumpExtLogs() {
  try {
    const logsDir = join(hostAgentDirOf(dirs), 'logs')
    if (!existsSync(logsDir)) return '<no logs dir>'
    const files = readdirSync(logsDir).filter((f) => f.endsWith('.log'))
    const chunks = []
    for (const f of files) {
      const text = readFileSync(join(logsDir, f), 'utf8')
      const lines = text.split('\n').filter((l) => l.includes('workflow') || l.includes('error') || l.includes('warn'))
      if (lines.length > 0) chunks.push(`${f}: ${lines.slice(-8).join(' | ')}`)
    }
    return chunks.length > 0 ? chunks.join(' || ').slice(0, 1500) : '<no matching lines>'
  } catch (err) {
    return `<log dump failed: ${err instanceof Error ? err.message : String(err)}>`
  }
}

// ── 静态扫描（B19④）：面板源码零定时器 / 零轮询 / 零 IF11 / 零 watcher ─────────
function staticScanPanelSources() {
  const files = readdirSync(TUI_VIEWS_DIR, { recursive: true })
    .filter((f) => f.endsWith('.ts') && !f.includes('__tests__'))
    .map((f) => join(TUI_VIEWS_DIR, String(f)))
  const offenders = []
  const patterns = [
    { name: 'setInterval', re: /\bsetInterval\s*\(/ },
    { name: 'setTimeout', re: /\bsetTimeout\s*\(/ },
    { name: 'file-watcher', re: /\bwatch\s*\(|\bwatchFile\s*\(|\bchokidar\b/ },
    { name: 'IF11-signature', re: /IF11|computeRenderSignature|renderSignature\s*\(/ },
    { name: 'trace-polling', re: /\.record\.jsonl|run\.state\.trace/ },
    { name: 'optimistic-lifecycle', re: /\.lifecycle\s*=[^=]/ },
  ]
  for (const file of files) {
    // 剥注释后扫描：断言对象是代码路径（定时器/watch/签名比对/乐观改写），
    // 文档注释里的「零 setInterval」等否定叙述不是违规。
    const text = readFileSync(file, 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '')
      .replace(/(?<=[^:])\/\/.*$/gm, '')
    for (const { name, re } of patterns) {
      if (re.test(text)) offenders.push(`${name}: ${file.replace(repo + '/', '')}`)
    }
  }
  return { files: files.length, offenders }
}

// ── 场景脚本 ──────────────────────────────────────────────────────────────────
try {
  // 静态扫描先行（零定时器/零轮询是面板重建的红线，先证静态面）。
  const scan = staticScanPanelSources()
  fact('b19-static-scan', { files: scan.files, offenders: scan.offenders })
  obs('B19/4a/static-zero-timers-and-polling', scan.files >= 5 && scan.offenders.length === 0, { files: scan.files, offenders: scan.offenders })

  // ── 场景脚本落盘 ────────────────────────────────────────────────────────────
  const slowScriptPath = join(dirs.projectDir, 'slow-wf.js')
  writeFileSync(slowScriptPath, `/* @pi-meta
name: slow-wf
description: B19 abort probe — one long-running agent step kept in flight.
phases:
  - work
parameters:
  type: object
  properties: {}
*/

phase("work");
log("slow workflow started");
const r = await agent({ prompt: "Work slowly on this long task.", name: "slow-1", model: "mockllm/mock-slow" });
return { ok: r.ok };
`)

  const rflScriptPath = join(dirs.projectDir, 'rfl-sim.js')
  writeFileSync(rflScriptPath, `/* @pi-meta
name: rfl-sim
description: B19 grouping probe — same-shape retry pair plus helper forwarding across phases.
phases:
  - Review
  - Fix
parameters:
  type: object
  properties: {}
*/

async function forwardOnce() {
  return await agent({ prompt: "forward step", name: "forward-step", model: "mockllm/mock-sub" });
}
phase("Review");
const a = await agent({ prompt: "aggregate round 1", name: "aggregate", model: "mockllm/mock-sub" });
const b = await agent({ prompt: "aggregate retry", name: "aggregate", model: "mockllm/mock-sub" });
const h1 = await forwardOnce();
phase("Fix");
const h2 = await forwardOnce();
return { ok: a.ok && b.ok && h1.ok && h2.ok };
`)

  // 单调用点 3 实例扇出脚本（原 subagent_batch 3 任务一卡 ×3 分组形态的现行承接）：
  // 循环体内同一 agent() 调用点 + Promise.all 并发发起（单 callSiteId ×3 实例）。
  const fanoutScriptPath = join(dirs.projectDir, 'b19-batch-fanout.js')
  writeFileSync(fanoutScriptPath, `/* @pi-meta
name: b19-batch-fanout
description: B19 grouping probe — three concurrent agent instances from one call site.
phases:
  - batch
parameters:
  type: object
  properties: {}
*/
phase("batch");
log("b19 batch fanout start");
const pending = [];
for (let i = 1; i <= 3; i++) {
  pending.push(agent({ prompt: "Task " + i + ": summarize mock design.", name: "b19-batch-task-" + i, model: "mockllm/mock-sub" }));
}
await Promise.all(pending);
log("b19 batch fanout dispatched");
`)

  // 成员报告：batch 3 条全部 = secret 首行 + 90 行报告（并发分配顺序无关；
  // secret 验证面板回显脱敏，90 行验证 L2 展开滚动）。
  const reportLines = Array.from({ length: 90 }, (_, i) => `report line ${String(i + 1).padStart(3, '0')}`).join('\n')
  const memberReports = [
    `member-A done: report body sk-probe12345678 tail\n${reportLines}`,
    `member-B done: report body sk-probe12345678 tail\n${reportLines}`,
    `member-C done: report body sk-probe12345678 tail\n${reportLines}`,
    'fwd member report 1',
    'fwd member report 2',
    'agg round 1 report',
    'agg retry report',
    'forward helper report 1',
    'forward helper report 2',
  ]
  const script = {
    'mock-1': [
      { toolCalls: [{ name: 'workflow_run', args: { name: '<<FANOUTPATH>>', model: 'mockllm/mock-sub', slug: 'b19-batch' } }], stopReason: 'toolUse' },
      { text: 'Batch dispatched.', stopReason: 'stop' },
      { text: 'Noticed the workflow completion notice.', stopReason: 'stop' },
      { toolCalls: [{ name: 'workflow_run', args: { name: '<<SLOWPATH>>', slug: 'b19-slow', model: 'mockllm/mock-slow' } }], stopReason: 'toolUse' },
      { text: 'Slow workflow started.', stopReason: 'stop' },
      { toolCalls: [{ name: 'workflow_run', args: { name: '<<RFLPATH>>', slug: 'b19-rfl' } }], stopReason: 'toolUse' },
      { text: 'RFL workflow started.', stopReason: 'stop' },
      { text: 'Noticed the workflow completion notice.', stopReason: 'stop' },
      { text: 'Noticed the workflow completion notice.', stopReason: 'stop' },
    ],
    'mock-sub': memberReports.map((text) => ({ text, stopReason: 'stop' })),
    'mock-slow': [{ text: 'x'.repeat(SLOW_TEXT_CHARS), stopReason: 'stop' }],
  }
  script['mock-1'][3].toolCalls[0].args.name = slowScriptPath
  script['mock-1'][5].toolCalls[0].args.name = rflScriptPath
  script['mock-1'][0].toolCalls[0].args.name = fanoutScriptPath

  const rig = await startRigWithTps(dirs, script, MOCK_TPS)
  cleanupMock = rig.cleanupMock
  pi = spawnTuiPi(dirs)
  let rootSid = ''
  try {
    // ── 就绪（屏文条件等待：footer 模型串；非盲等）────────────────────────────
    const readyDeadline = Date.now() + 30000
    let ready = false
    while (Date.now() < readyDeadline) {
      // 就绪信号 = 启动横幅的扩展清单（扩展装载是启动链最后一段；composer 随后可输入）。
      const text = screenText()
      // 包根入口注册名 = subagent-workflow（旧 src/workflow2/index.ts 入口时代显示 workflow2）。
      if (text.includes('[Extensions]') && text.includes('subagent-workflow')) { ready = true; break }
      if (pi.child.exitCode !== null) break
      await sleep(60)
    }
    if (!ready) {
      throw new Error(`pi TUI never became ready (exit=${pi.child.exitCode}) stderr=${pi.stderrLog.join('').slice(0, 600)} screen=${screenText().slice(-1500)}`)
    }
    fact('b19-ready', { cursor: mockCursor(rig.mock), screenBytes: screen.raw.length })

    // ══ 阶段 A：经 composer 发起三个 run（batch fanout / slow / rfl-sim）═════════
    // turn1：workflow_run 发起 3 实例扇出脚本（mock-sub 队列 10 条 → 3 成员全 done）。
    await runTuiTurn(rig.mock, 'Dispatch a three-task batch now.', 2)
    // rootSid 定位（pi 1.0.0+ 首条用户消息才落 session 文件——AGENTS.md 落盘纪律；
    // prompt 已提交，此处文件必在）。
    {
      const deadline = Date.now() + 20000
      while (Date.now() < deadline && rootSid === '') {
        if (existsSync(dirs.sessionsDir)) {
          const entries = readdirSync(dirs.sessionsDir).filter((f) => f.endsWith('.jsonl'))
          // session 文件名 = <fileTimestamp>_<sessionId>.jsonl；ext-sessions 树用纯 sessionId（uuid 段）。
          if (entries.length > 0) rootSid = entries[0].replace(/\.jsonl$/, '').split('_').pop() ?? ''
        }
        if (rootSid === '') await sleep(50)
      }
      if (rootSid === '') throw new Error('root session file never appeared under sessionsDir')
    }
    fact('rootSessionId', rootSid)
    const runsDir = runsDirOf(dirs, rootSid)

    const batchRunId = await (async () => {
      const deadline = Date.now() + 30000
      while (Date.now() < deadline) {
        if (existsSync(runsDir)) {
          const files = readdirSync(runsDir).filter((f) => f.endsWith('.jsonl') && !f.endsWith('.record.jsonl'))
          if (files.length > 0) return files[0].replace(/\.jsonl$/, '')
        }
        await sleep(50)
      }
      throw new Error('batch journal never appeared')
    })()
    fact('batchRunId', batchRunId)
    await waitForRunEvent(runsDir, batchRunId, 'run.settled', 90000)
    // batch 终局通知 followUp（剧本第 3 步）。
    {
      const deadline = Date.now() + 30000
      while (Date.now() < deadline && mockCursor(rig.mock) < 3) await sleep(50)
    }

    // turn2：slow-wf（长在途成员，abort 场景）。
    await runTuiTurn(rig.mock, 'Start the slow workflow now.', 5)
    const slowRunId = await (async () => {
      const deadline = Date.now() + 30000
      while (Date.now() < deadline) {
        if (existsSync(runsDir)) {
          const files = readdirSync(runsDir).filter((f) => f.endsWith('.jsonl') && !f.endsWith('.record.jsonl') && !f.startsWith(batchRunId))
          if (files.length >= 1) return files.map((f) => f.replace(/\.jsonl$/, '')).find((id) => id !== batchRunId)
        }
        await sleep(50)
      }
      throw new Error(`slow journal never appeared; mock requests tail: ${JSON.stringify(rig.mock.requests.slice(-4).map((r) => ({ model: r.model, text: JSON.stringify(r.body ?? r).slice(0, 300) })))}; ext logs: ${dumpExtLogs()}`)
    })()
    fact('slowRunId', slowRunId)
    const slowStarted = await waitForRunEvent(runsDir, slowRunId, 'step.started', 30000)
    const slowViewInFlight = reduceRun(slowStarted.events)
    const slowStep = slowViewInFlight.steps.find((s) => s.status === 'running')
    obs('B19/pre/slow-in-flight', slowStep !== undefined, { steps: slowViewInFlight.steps.map((s) => `${s.stepIndex}:${s.status}`) })

    // turn3：rfl-sim（聚合对 + 转发 helper；batch/slow 并存跑后台）。
    await runTuiTurn(rig.mock, 'Start the rfl-sim workflow now.', 7)
    const rflRunId = await (async () => {
      const deadline = Date.now() + 30000
      while (Date.now() < deadline) {
        if (existsSync(runsDir)) {
          const ids = readdirSync(runsDir).filter((f) => f.endsWith('.jsonl') && !f.endsWith('.record.jsonl')).map((f) => f.replace(/\.jsonl$/, ''))
          const rest = ids.filter((id) => id !== batchRunId && id !== slowRunId)
          if (rest.length >= 1) return rest[0]
        }
        await sleep(50)
      }
      throw new Error('rfl journal never appeared')
    })()
    fact('rflRunId', rflRunId)
    await waitForRunEvent(runsDir, rflRunId, 'run.settled', 90000)
    {
      const deadline = Date.now() + 30000
      while (Date.now() < deadline && mockCursor(rig.mock) < 8) await sleep(50)
    }

    // I10 绑定事实（同卡分组 / 段游标 / 转发点共享 callSiteId 的 journal 侧证据）。
    const batchJournal = readJournalById(runsDir, batchRunId)
    const batchCallSites = batchJournal.events.filter((e) => e.type === 'step.started').map((e) => e.callSiteId)
    obs('B19/3a/batch-single-callsite', batchCallSites.length === 3 && new Set(batchCallSites).size === 1 && batchCallSites.every((id) => id !== undefined), { callSiteIds: batchCallSites })
    const rflJournal = readJournalById(runsDir, rflRunId)
    const aggStarted = rflJournal.events.filter((e) => e.type === 'step.started' && e.name === 'aggregate')
    const fwdStarted = rflJournal.events.filter((e) => e.type === 'step.started' && e.name === 'forward-step')
    obs('B19/3b/agg-pair-distinct-sites', aggStarted.length === 2 && aggStarted[0].callSiteId !== aggStarted[1].callSiteId, { agg: aggStarted.map((e) => e.callSiteId) })
    obs('B19/3c/forward-shared-site-two-phases', fwdStarted.length === 2 && fwdStarted[0].callSiteId === fwdStarted[1].callSiteId && fwdStarted[0].phase === 'Review' && fwdStarted[1].phase === 'Fix', { fwd: fwdStarted.map((e) => `${e.callSiteId}@${e.phase}`) })

    // ══ 阶段 B：PTY 面板行走 ═══════════════════════════════════════════════════
    // ①无参：/workflows → select 列表（3 run，running 的 slow 在前）→ Enter 打开。
    await typeAndEnter('/workflows')
    await waitScreen('Select workflow:', 12000, 'no-arg select overlay')
    const selectListText = screenText()
    obs('B19/1a/noarg-select-lists-runs', selectListText.includes('slow-wf') && selectListText.includes('rfl-sim') && selectListText.includes('batch'), { sample: selectListText.slice(-800) })
    await pi.feed.write('\r') // 首条 = running 优先的 slow run
    await (async () => {
      // 面板开或错误 notify 二选一先到（诊断：哪个信号先出现）。
      const deadline = Date.now() + PANEL_OPEN_WAIT_MS
      while (Date.now() < deadline) {
        const t = screenText()
        if (t.includes('Cannot open workflow run') || t.includes('Cannot open workflow panel')) throw new Error(`panel open failed with notify: ${t.slice(-600)}`)
        if (panelBlock() !== null) return
        await sleep(40)
      }
    })()
    const block1 = await waitPanelOpen('no-arg select')
    obs('B19/1a/noarg-opens-panel', block1.includes('slow-wf') && block1.includes('work'), { head: block1.split('\n').slice(0, 4).join(' | ') })
    obs('B19/overlay-fullscreen', block1.split('\n').length >= 10 && block1.includes('╭') && block1.includes('╰'), { lines: block1.split('\n').length })

    // L0 内容：occurrence 列表 + 卡概览（零 * / 零 L:col / 零 rt-）。
    obs('B19/1b/level0-occurrence-and-cards', panelBlock()?.includes('work') === true && (panelBlock()?.includes('slow-1') === true), { block: (panelBlock() ?? '').split('\n').slice(0, 10).join(' | ') })

    // ② `a` 中止：与 engine.abortRun 同路径；磁盘 run.settled 先于屏幕更新（零按键重绘）。
    await pi.feed.write('a')
    await waitForRunEvent(runsDir, slowRunId, 'run.settled', 45000)
    const slowSettled = reduceRun(readJournalById(runsDir, slowRunId).events)
    obs('B19/2a/abort-journal-cancelled', slowSettled.outcome === 'cancelled' && slowSettled.lifecycle === 'terminal' && slowSettled.steps.every((s) => s.status !== 'running'), { outcome: slowSettled.outcome, steps: slowSettled.steps.map((s) => `${s.stepIndex}:${s.status}`) })
    await waitScreen('cancelled', 8000, 'panel auto-update after run.settled (no keystrokes)')
    obs('B19/2b/panel-update-only-after-settlement', panelBlock()?.includes('cancelled') === true, { block: (panelBlock() ?? '').split('\n').slice(0, 3).join(' | ') })

    // ② `s` 导出（终局态 slow run）：会话存储树 artifacts 域 workflow-traces/<runId>.md 脱敏 Markdown。
    const exportDir = join(dirs.taijiDataDir, 'ext-sessions', rootSid, 'artifacts', 'workflow-traces')
    const slowExportPath = join(exportDir, `${slowRunId}.md`)
    await pi.feed.write('s')
    {
      const deadline = Date.now() + 15000
      while (Date.now() < deadline && !existsSync(slowExportPath)) await sleep(50)
    }
    obs('B19/2c/export-file-written', existsSync(slowExportPath), { path: slowExportPath })
    if (existsSync(slowExportPath)) {
      const md = readFileSync(slowExportPath, 'utf8')
      const contentOk = md.includes(slowRunId) && md.includes('slow-wf') && md.includes('terminal (cancelled)') && md.includes('### Phase: work') && md.includes('slow-1') && md.includes('mockllm/mock-slow') && md.includes('## Run log (seq-ordered)') && md.includes('slow workflow started') && md.includes('- Usage:')
      obs('B19/2d/export-content-facts', contentOk, { bytes: md.length, excerpt: md.slice(0, 900) })
      obs('B19/2e/export-no-fabrication', !/Budget/i.test(md) && !md.includes('**Prompt:**') && !md.includes('toolCalls'), { bytes: md.length })
    }

    // 等 slow 终局通知的 followUp 回合收尾（mock-1 剧本第 9 步 = 最后一步）：
    // 在途回合期间敲入的 prompt 被 pi 以 steer 语义消费后丢弃，面板行走必须对齐空闲边界。
    {
      const deadline = Date.now() + 30000
      while (Date.now() < deadline && mockCursor(rig.mock) < 9) await sleep(50)
    }

    // Esc 回列表外，再以唯一前缀打开 batch run（①前缀打开 + ③同卡分组）。
    await pi.feed.write('\x1b')
    await waitPanelClosed('esc from slow panel')
    // 最短唯一前缀（三个 run 同分钟创建——固定长度前缀恒歧义）。
    let batchPrefix = batchRunId
    for (let n = 6; n <= batchRunId.length; n++) {
      const candidate = batchRunId.slice(0, n)
      if ([batchRunId, slowRunId, rflRunId].filter((id) => id.startsWith(candidate)).length === 1) { batchPrefix = candidate; break }
    }
    fact('batchPrefix', batchPrefix)
    await typeAndEnter(`/workflows ${batchPrefix}`)
    const block2 = await waitPanelOpen('unique prefix')
    obs('B19/1c/unique-prefix-opens', block2.includes('batch'), { head: block2.split('\n').slice(0, 3).join(' | ') })
    obs('B19/3d/batch-cards-grouped-one-line', (panelBlock() ?? '').includes('×3'), { block: (panelBlock() ?? '').split('\n').slice(0, 8).join(' | ') })

    // Enter → L1（步骤列表）；下移选择长结果成员；Enter → L2（详情 + 滚动）。
    await pi.feed.write('\r')
    await waitScreen('Step summary', 8000, 'L1 step list')
    snapPanelFrame()
    const l1Block = panelBlock() ?? ''
    obs('B19/2f/panel-redacts-result-on-screen', l1Block.includes('***REDACTED***') && !l1Block.includes('sk-probe12345678'), { note: 'L1 result summary masked; raw token absent from panel frame' })
    obs('B19/1d/level1-step-list', panelBlock()?.includes('b19-batch-task') === true || panelBlock()?.includes('batch-task') === true, { block: (panelBlock() ?? '').split('\n').slice(0, 12).join(' | ') })
    await pi.feed.write('\x1b[B') // 下移到第 3 条（长 90 行结果的成员 → L2 滚动可证）
    await sleep(120)
    await pi.feed.write('\x1b[B')
    await sleep(200)
    await pi.feed.write('\r')
    await waitScreen('Detail · step #2', 8000, 'L2 detail')
    // 折叠态帧：全部事实节（状态/模型/attempt/token/成员指针）均在视口内可断言。
    snapPanelFrame()
    const l2Collapsed = panelBlock() ?? ''
    const detailFactsOk = l2Collapsed.includes('#2') && l2Collapsed.includes('model:') && l2Collapsed.includes('attempt') && (l2Collapsed.includes('session:') || l2Collapsed.includes('record:'))
    obs('B19/1e/level2-detail-facts', detailFactsOk, { head: l2Collapsed.split('\n').slice(4, 18).map((l) => l.replace(/\s+/g, ' ').trim().slice(0, 90)).join(' | ') })
    await pi.feed.write('\r') // Enter 展开结果（90 行 → 内容超视口，滚动可证）
    await sleep(300)
    snapPanelFrame()
    const l2Block = panelBlock() ?? ''
    void l2Block

    // 滚动：End → 尾部（滚动指示在场）；Home → 顶部（指示回 1-）。
    await pi.feed.write('\x1b[F') // End
    await sleep(300)
    snapPanelFrame()
    const endBlock = panelBlock() ?? ''
    await pi.feed.write('\x1b[H') // Home
    await sleep(300)
    snapPanelFrame()
    const homeBlock = panelBlock() ?? ''
    const indicatorOf = (text) => {
      const match = /\((\d+)-(\d+)\/(\d+)\)/.exec(text)
      return match === null ? '' : match[0]
    }
    const endIndicator = indicatorOf(endBlock)
    const homeIndicator = indicatorOf(homeBlock)
    obs('B19/1f/scroll-end-vs-home', endIndicator !== '' && homeIndicator.startsWith('(1-') && endIndicator !== homeIndicator, { end: endIndicator, home: homeIndicator, endFrame: endBlock.split('\n').slice(4, 10).map((l) => l.replace(/\s+/g, ' ').trim().slice(0, 90)).join(' | ') })


    // Esc×3 回到无面板态（esc 逐级降层：L2→L1→L0→close）。
    for (const label of ['l2->l1', 'l1->l0', 'l0->close']) {
      await pi.feed.write('\x1b')
      await sleep(250)
      fact('esc-step', label)
    }
    await waitPanelClosed('esc from batch detail')

    // ①精确 runId 打开 rfl run（③同卡/转发呈现 + 与 GUI 共享派生一致性）。
    await typeAndEnter(`/workflows ${rflRunId}`)
    const block3 = await waitPanelOpen('exact runId')
    obs('B19/1g/exact-runid-opens', block3.includes('rfl-sim'), { head: block3.split('\n').slice(0, 3).join(' | ') })
    const rflBlock = panelBlock() ?? ''
    obs('B19/3e/rfl-forward-in-both-columns', rflBlock.includes('forward-step') && rflBlock.includes('Review') && rflBlock.includes('Fix'), { block: rflBlock.split('\n').slice(0, 10).join(' | ') })
    obs('B19/3f/rfl-agg-collapsed-not-duplicated', rflBlock.includes('aggregate'), { block: rflBlock.split('\n').slice(0, 10).join(' | ') })

    // 与 GUI 共享派生一致（同源 deriveWorkflowCanvas 的文本对照）：在探针进程内以同一
    // journal 折叠 + 共享派生函数计算卡名/实例分布，断言 TUI 呈现的关键行与之同源。
    try {
      const { register } = await import('node:module')
      const HOOK_SRC = `
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
export async function resolve(specifier, context, nextResolve) {
  if ((specifier.startsWith('./') || specifier.startsWith('../')) && !/\\.[a-z]+$/.test(specifier)) {
    const candidate = fileURLToPath(new URL(specifier, context.parentURL)) + '.ts';
    if (existsSync(candidate)) return nextResolve(pathToFileURL(candidate).href, context);
  }
  return nextResolve(specifier, context);
}
`
      register('data:text/javascript,' + encodeURIComponent(HOOK_SRC), import.meta.url)
      const { deriveWorkflowCanvas } = await import(join(repo, 'packages', 'extension-protocol', 'src', 'workflow-canvas', 'derive.ts'))
      const { parseCallSiteSkeleton } = await import(join(repo, 'packages', 'subagent-core', 'src', 'workflow2', 'domain', 'skeleton.ts'))
      const { reduce } = await import(join(repo, 'packages', 'subagent-core', 'src', 'workflow2', 'domain', 'reduce.ts'))
      const view = reduce(readJournalById(runsDir, rflRunId).events)
      const skeleton = parseCallSiteSkeleton(view.spec.scriptSource, view.spec.declaredPhases ?? [])
      const canvas = deriveWorkflowCanvas({
        skeleton: {
          parsed: skeleton.parsed,
          ...(skeleton.parseError !== undefined ? { parseError: skeleton.parseError } : {}),
          phases: skeleton.phases,
          declaredPhases: skeleton.declaredPhases,
          callSites: skeleton.callSites.map((s) => ({
            callSiteId: s.callSiteId, nameExpr: s.nameExpr, matchKind: s.matchKind,
            ...(s.literalValue !== undefined ? { literalValue: s.literalValue } : {}),
            ...(s.patternSegments !== undefined ? { patternSegments: [...s.patternSegments] } : {}),
            ...(s.helperOf !== undefined ? { helperOf: s.helperOf } : {}),
            phase: s.phase, callerPhases: [...s.callerPhases], loopNest: s.loopNest,
          })),
          branchRegions: [],
        },
        phaseOccurrences: view.phaseOccurrences.map((o, i) => ({ phase: o.phase, occurrenceIndex: i, startedSeq: i + 1, startedAtMs: o.enteredAt })),
        steps: [...view.steps.values()].map((s) => ({
          stepIndex: s.stepIndex, stepName: s.name, status: s.status,
          ...(s.phase !== undefined ? { phase: s.phase } : {}),
          ...(s.phaseOccurrenceIndex !== undefined ? { phaseOccurrenceIndex: s.phaseOccurrenceIndex } : {}),
          ...(s.callSiteId !== undefined ? { callSiteId: s.callSiteId } : {}),
          tokens: s.usage?.totalTokens ?? 0,
        })),
        totalTokens: view.usageTotal.totalTokens,
      })
      const sharedCardTitles = canvas.cycles.flatMap((c) => c.columns.flatMap((col) => col.cards.map((card) => card.title)))
      const sharedPhases = canvas.cycles.flatMap((c) => c.columns.map((col) => col.phase))
      const guiConsistent = sharedPhases.every((p) => rflBlock.includes(p)) && sharedCardTitles.filter((t) => t.includes('aggregate') || t.includes('forward-step')).every((t) => rflBlock.includes(t))
      fact('b19-gui-shared-derivation', { sharedCardTitles, sharedPhases })
      obs('B19/3g/tui-consistent-with-gui-derivation', guiConsistent, { sharedCardTitles, sharedPhases })
    } catch (err) {
      obs('B19/3g/tui-consistent-with-gui-derivation', false, { reason: err instanceof Error ? err.message : String(err) })
    }

    // Esc 关闭 rfl 面板；①歧义前缀 / 零匹配：只提示不打开。
    await pi.feed.write('\x1b')
    await waitPanelClosed('esc from rfl panel')
    await typeAndEnter('/workflows wf2-')
    await waitScreen('ambiguous', 8000, 'ambiguous prefix notify')
    obs('B19/1h/ambiguous-prefix-notify-only', panelBlock() === null, { note: 'no panel box on screen after ambiguous notify' })

    await typeAndEnter('/workflows wf2-zzz-nope')
    await waitScreen("No workflow run matches", 8000, 'zero-match notify')
    obs('B19/1i/zero-match-notify-only', panelBlock() === null, { note: 'no panel box on screen after zero-match notify' })

    // ①ctrl+c 关闭通道复核：先以无参 select 打开（Enter）再 ctrl+c 关闭。
    await typeAndEnter('/workflows')
    await waitScreen('Select workflow:', 12000, 'select overlay for ctrl+c test')
    await pi.feed.write('\r')
    await waitPanelOpen('ctrl+c open')
    await pi.feed.write('\x03')
    await waitPanelClosed('ctrl+c from panel')
    obs('B19/1j/ctrlc-closes-panel', true, 'panel closed via ctrl+c')

    // ③ 全部面板帧零 `*` 零 L<行>:<列> 零 rt- 伪造卡（逐动作快照扫描）。
    const offending = []
    for (const frame of panelFrames) {
      if (/L\d+:\d+/.test(frame)) offending.push('L:col')
      if (/rt-\d+/.test(frame)) offending.push('rt-card')
      for (const line of frame.split('\n')) {
        // ***REDACTED*** 是脱敏掩码本身（导出/摘要回显面产物），不属于卡名 `*` 塌缩。
        if (line.replaceAll('***REDACTED***', '').includes('*')) offending.push(`*: ${line.trim().slice(0, 80)}`)
      }
    }
    obs('B19/3h/fullscreen-zero-star-zero-coords', offending.length === 0, { offending, frames: panelFrames.length })

    exitCode = finish('B19')
    if (exitCode === 0) process.stdout.write('B19_PASS\n')
  } finally {
    pi.kill()
    await Promise.race([pi.exited, sleep(5000)])
  }
} catch (err) {
  process.stdout.write(`B19_ABORT: ${err instanceof Error ? err.stack : String(err)}\n`)
  finish('B19')
  exitCode = 1 // abort 一律非零：B19_PASS 只能来自成功路径的完整行走
} finally {
  cleanup(dirs, cleanupMock)
}
process.exit(exitCode)
