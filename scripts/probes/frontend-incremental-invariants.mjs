/**
 * [frontend-incremental T10] 不变量静态扫描 + 多端独立 DeltaBatchCoalescer ack 水位验证。
 *
 * 验收（acceptance.md T10，覆盖 G3；design.md「pi 会话文件写入面」行：本设计不触碰
 * 文件写入面，runtime 对 pi 会话目录零写点不变）：
 * - 本次改动（含未提交工作树与未跟踪新文件）新增行对 pi 会话写入面零触碰；
 * - runtime 存量会话目录符号触达文件 ⊆ 登记白名单（ADR-0062 合法边界形态 + 只读 +
 *   运维清理；白名单外新文件出现 = 新写入面接入未登记，红）；
 * - 本次改动新增行（剥注释，限运行时产品代码）零 setTimeout( / setInterval( / fs.watch(
 *   （ADR-0190 时间阈值禁令的静态防线；vue watch 响应式订阅与 config.setTimeout 协议字面量
 *   不在禁令域；测试 / 验收基建按白名单⑤ 不判，命中逐条以 TIMER_WATCH_TEST_INFRA 列出；
 *   产品侧唯一例外 = 展示型时钟登记表 PRODUCT_TIMER_ALLOWLIST，见该表头注释）；
 * - 多端独立 ack 水位：两个连接各自持有 ack 水位 / 上一条批锚 / held——A 的 ack 只释放
 *   A，B 未 ack 不被 A 的 ack 放行（ADR-0206 ③ 引导位 + per-connection 簿记）。
 *
 * ── 扫描①口径：结构化路径构造（路线 A）而非纯词表 ──
 * 选路线 A 的理由：词表作为否定式目标的唯一证明力不足——`join(dataDir,'agent','sessions')`
 * 分段书写即零命中（本 diff 的 seed 脚本就是该形态），绿了也不代表「没有写面」。路线 A
 * 把「写面触碰」定义成路径构造事实，结构化检测本体约 60 行（注释剥离器是 F-06-1 的独立要求，
 * 不属本项成本）；误报面靠「同一次调用参数内 agent 与 sessions 同现」收紧（`subagents` /
 * `ext-sessions` 这类单侧词不命中，实 diff 零误报），故不降级到路线 B。
 *   路 A1 结构化：新增行内 join( / resolve( 调用参数里 agent 与 sessions 同现即命中，
 *     覆盖 `join(x,'agent','sessions')` 与 `join(agentDir,'sessions')` 两种分段形态，
 *     跨行未闭合的调用按后续新增行续拼判定；行内数组字面量接 join（
 *     `[a,'agent','sessions'].join('/')`，元素在调用括号外、参数文本只有分隔符）另取
 *     方括号内 token 判 agent 与 sessions 同现。
 *   路 A2 符号：新增行 import / 引用会话目录符号（getSessionsDir / sessionsRoot）或出现
 *     `agent/sessions` 路径字面量即命中——旧词表保留为第二路，不再是唯一一路。
 *   已知盲区（诚实声明，与 .githooks/check_pi_direct_write.py「跨文件数据流不可判定」
 *     同口径）：① 字符串经变量跨语句中转（const a='agent'; const s='sessions';
 *     join(root,a,s)）；② 跨文件数据流静态不可判定；③ 数组字面量 join 仅判行内形态——
 *     数组跨行书写（`[` 与 `].join(` 不在同一新增行）与数组元素含 `]` / 为运行时变量
 *     表达式（token 不在方括号内文本）的形态不判。
 *
 * ── 扫描①载体过滤：只判可执行代码，文案与注释不是写点 ──
 *   - JS/TS/Vue 家族：剥 `//` 行注释、JS 块注释与 Vue 模板注释（保留字符串字面量，检测
 *     要读引号内分段）；Python/Shell 剥 `#` 行注释与 Python 三引号串。
 *   - `.json`：只认结构化路径构造语法（调用语法 + 双段引号 token，或相邻引号 token 对），
 *     自然语言字段（如 e2e-map 的 summary）不计。
 *   - `.md` / `.snap` 等纯文本载体：不构成写点，计数后跳过。分类按扩展名（可执行性），
 *     不是逐文件豁免名单——代码文件里出现 `agent/sessions` 字面量仍算命中。
 *   - 已登记的合成夹具（.githooks/check_pi_direct_write.py ALLOWLIST ↔ 登记表 §4 条目）命中
 *     以 `registered` 标注列出、不计红：该名单不在本脚本内另立（单一源自 R1 hook），
 *     解析失败即 fail-closed（有命中时一律按未登记处理）。
 *
 * 结构：四段独立判定、失败不短路（旧版在扫描①就直接 exit，导致②③与 coalescer 段从未
 * 真实执行）；coalescer 驱动段经 spawn 自身 + `--import tsx` 在子进程加载 packages/runtime
 * 的 TS 源（验收命令行恒为 `node scripts/probes/...`，单文件双模式）。
 * 零新增 npm 依赖（仅用仓库已有 tsx）。PASS = 每段 pass + 输出 INVARIANTS_OK + exit 0。
 * 口径外部可证伪：`--detect "<样本>"` 直接跑扫描①判定并输出 DETECT=hit|miss。
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

const BASE = '0ba0bf907'
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

if (process.argv.includes('--coalescer-probe')) {
  await runCoalescerProbe()
  process.exit(0)
}

// ─────────────────────────── 载体分类与注释剥离 ───────────────────────────

const SLASH_PROFILE = { lineComments: ['//'], blockComments: [['/*', '*/'], ['<!--', '-->']] }
const HASH_PROFILE = { lineComments: ['#'], blockComments: [['"""', '"""'], ["'''", "'''"]] }

/** 可执行代码后缀 → 注释语法（数据载体不在此表：`.json` 走结构化检测，其余按纯文本跳过）。 */
const CODE_SUFFIX_PROFILE = new Map([
  ['.ts', SLASH_PROFILE], ['.tsx', SLASH_PROFILE], ['.mts', SLASH_PROFILE], ['.cts', SLASH_PROFILE],
  ['.js', SLASH_PROFILE], ['.jsx', SLASH_PROFILE], ['.mjs', SLASH_PROFILE], ['.cjs', SLASH_PROFILE],
  ['.vue', SLASH_PROFILE],
  ['.py', HASH_PROFILE], ['.sh', HASH_PROFILE], ['.bash', HASH_PROFILE], ['.zsh', HASH_PROFILE],
])

function suffixOf(file) {
  const slash = file.lastIndexOf('/')
  const dot = file.lastIndexOf('.')
  return dot > slash ? file.slice(dot) : ''
}

/** code（可执行代码）/ json（结构化数据，只认路径构造语法）/ data（纯文本载体，非写点）。 */
function kindOf(file) {
  if (CODE_SUFFIX_PROFILE.has(suffixOf(file))) return 'code'
  return suffixOf(file) === '.json' ? 'json' : 'data'
}

/**
 * 剥掉一行里的注释，保留字符串字面量（结构化检测要读引号内的分段）。
 * state.block 跨行携带（块注释可跨行），调用方在每个 diff hunk 起点重置。
 */
function stripComments(line, profile, state) {
  let out = ''
  let i = 0
  while (i < line.length) {
    if (state.block) {
      const closeAt = line.indexOf(state.block[1], i)
      if (closeAt === -1) return out
      i = closeAt + state.block[1].length
      state.block = null
      continue
    }
    const block = profile.blockComments.find(([open]) => line.startsWith(open, i))
    if (block) {
      state.block = block
      i += block[0].length
      continue
    }
    const ch = line[i]
    if (ch === '"' || ch === "'" || ch === '`') {
      let j = i + 1
      while (j < line.length) {
        if (line[j] === '\\') { j += 2; continue }
        if (line[j] === ch) { j += 1; break }
        j += 1
      }
      out += line.slice(i, j)
      i = j
      continue
    }
    if (profile.lineComments.some((mark) => line.startsWith(mark, i))) break
    out += ch
    i += 1
  }
  return out
}

// ─────────────────────────── 扫描①检测原语 ───────────────────────────

/** 路径构造调用点（路 A1 入口）。 */
const CALL_SITE_SCAN_RE = /\b(?:join|resolve)\s*\(/g
const CALL_SITE_ANY_RE = /\b(?:join|resolve)\s*\(/
/** 参数文本里 agent / sessions 作为独立词出现（`subagents`、`ext-sessions` 不算）。 */
const AGENT_TOKEN_RE = /(?:^|[^A-Za-z])agent/i
const SESSIONS_TOKEN_RE = /(?:^|[^A-Za-z])sessions/i
/** JSON 结构化分段形态：相邻两个引号 token 恰为 agent / sessions。 */
const JSON_SEGMENT_PAIR_RE = /["']agent["']\s*,\s*["']sessions["']|["']sessions["']\s*,\s*["']agent["']/
/** 路 A2 词表（会话目录符号 / 会话路径字面量）。拆写构造：本脚本自身新增行不得自成命中
 *  （词表三词与 `agent/sessions` 均不在源码文本中连续出现，也不留数组字面量接 join 的
 *  形态——数组字面量 join 已是路 A1 检测面，数组元素含 sessions 会自伤）。 */
const SESSIONS_LEXICAL_RE = new RegExp('getSessions' + 'Dir' + '|agent' + '/sessions' + '|sessions' + 'Root')
/** 扫描②的 grep 目标符号（同样拆写，避免本脚本新增行被扫描①的符号路命中）。 */
const SESSIONS_SYMBOL = 'getSessions' + 'Dir'

/** 从 `(` 之后取到配对 `)` 的参数文本；行内未闭合返回 null。 */
function callArgsText(text, from) {
  let depth = 1
  for (let i = from; i < text.length; i += 1) {
    if (text[i] === '(') depth += 1
    else if (text[i] === ')') {
      depth -= 1
      if (depth === 0) return text.slice(from, i)
    }
  }
  return null
}

/** 单段文本里是否存在「同一次 join/resolve 调用内 agent 与 sessions 同现」的路径构造。 */
function sessionsPathConstruction(text) {
  CALL_SITE_SCAN_RE.lastIndex = 0
  let match = CALL_SITE_SCAN_RE.exec(text)
  while (match !== null) {
    const args = callArgsText(text, match.index + match[0].length)
    if (args !== null && AGENT_TOKEN_RE.test(args) && SESSIONS_TOKEN_RE.test(args)) return true
    match = CALL_SITE_SCAN_RE.exec(text)
  }
  return false
}

/**
 * 行内数组字面量接 join/resolve：`[a, 'agent', 'sessions'].join('/')` 的元素在调用括号
 * 外，路 A1 取参判定不到（参数文本只有分隔符）。取方括号内 token 判 agent 与 sessions
 * 同现；仅判行内形态——跨行数组与元素含 `]`/变量的形态不判（头注释已知盲区③）。
 */
const ARRAY_LITERAL_JOIN_RE = /\[([^\][\n]*)\][ \t]*\.\s*(?:join|resolve)\s*\(/g
function arrayLiteralJoinHit(text) {
  ARRAY_LITERAL_JOIN_RE.lastIndex = 0
  let match = ARRAY_LITERAL_JOIN_RE.exec(text)
  while (match !== null) {
    if (AGENT_TOKEN_RE.test(match[1]) && SESSIONS_TOKEN_RE.test(match[1])) return true
    match = ARRAY_LITERAL_JOIN_RE.exec(text)
  }
  return false
}

/** 调用括号跨行未闭合（跨行书写的 join 需要接上后续新增行再判）。 */
function hasUnclosedCall(text) {
  CALL_SITE_SCAN_RE.lastIndex = 0
  let match = CALL_SITE_SCAN_RE.exec(text)
  while (match !== null) {
    if (callArgsText(text, match.index + match[0].length) === null) return true
    match = CALL_SITE_SCAN_RE.exec(text)
  }
  return false
}

/** 代码行命中 = 路 A2（符号 / 路径字面量）∪ 路 A1（结构化路径构造，含数组字面量 join）。 */
function sessionsCodeHit(strippedText) {
  return SESSIONS_LEXICAL_RE.test(strippedText) || sessionsPathConstruction(strippedText) || arrayLiteralJoinHit(strippedText)
}

/** JSON 载体：只认结构化路径构造语法，自然语言字段里的提法不计。 */
function sessionsJsonHit(rawText) {
  const text = rawText.trim()
  if (text === '') return false
  if (JSON_SEGMENT_PAIR_RE.test(text)) return true
  if (!CALL_SITE_ANY_RE.test(text)) return false
  return AGENT_TOKEN_RE.test(text) && SESSIONS_TOKEN_RE.test(text)
}

/**
 * 检测器正反对照（正对照样本对与检测原语不同源）：样本与期望逐条硬编码登记在
 * SELF_TEST_SAMPLES 表，期望值是独立人工判定，不经检测原语或共享常量生成。
 * 样本源码逐条独立拆写拼出真实形态——拆写是自伤规避：本脚本自身新增行也在扫描①
 * 范围内，样本若整写（join( 与参数连续、或数组字面量接 join）会被扫描①判成写面。
 */
const SELF_TEST_SAMPLES = [
  ['split-join-args', 'code', "path." + "join" + "(inst.dataDir, 'agent', 'sessions', dir)", true],
  ['agentdir-form', 'code', "join" + "(agentDir, 'sessions')", true],
  ['symbol-form', 'code', "import { getSessions" + "Dir } from '@taiji/shared/paths'", true],
  ['comment-form', 'code', "// path." + "join" + "(x, 'agent', 'sessions')", false],
  ['array-literal-join', 'code', "[a, 'agent', 'sessions']" + ".join('/')", true],
  ['array-literal-join-one-sided', 'code', "['x', 'agent']" + ".join('/')", false],
  ['array-literal-join-multiline-blindspot', 'code', "[\n  'agent', 'sessions'\n]" + ".join('/')", false],
  ['json-pair', 'json', '["agent", "sessions"]', true],
  ['json-prose', 'json', 'runtime 对 agent' + '/sessions 零写点', false],
]

function sessionsScanSelfTest() {
  const strip = (sample) => stripComments(sample, SLASH_PROFILE, { block: null })
  const checks = SELF_TEST_SAMPLES.map(([name, detector, sample, expected]) => [
    name,
    detector === 'json' ? sessionsJsonHit(sample) : sessionsCodeHit(strip(sample)),
    expected,
  ])
  const broken = checks.filter(([, actual, expected]) => actual !== expected).map(([name]) => name)
  return broken.length === 0 ? 'ok' : `BROKEN(${broken.join(',')})`
}

/** 口径外部可证伪入口：`node scripts/probes/frontend-incremental-invariants.mjs --detect "<样本>"`
 *  按扫描①的判定逻辑（剥注释 + 路 A1/A2）输出 DETECT=hit|miss——验收方与审计 probe 可直接
 *  拿任意样本对账，不必读源码。 */
const detectFlag = process.argv.indexOf('--detect')
if (detectFlag !== -1) {
  const sample = process.argv[detectFlag + 1] ?? ''
  const hit = sessionsCodeHit(stripComments(sample, SLASH_PROFILE, { block: null }))
  console.log(`DETECT=${hit ? 'hit' : 'miss'}`)
  process.exit(0)
}

// ─────────────────────────── 差异收集 ───────────────────────────

const CONTINUATION_MAX_LINES = 8
const UNTRACKED_MAX_BYTES = 2 * 1024 * 1024

/** 新增行（含未提交工作树）：git diff BASE -U0 的 + 行，带文件 / 新文件行号 / hunk。 */
function gitAddedLines() {
  const out = execFileSync('git', ['diff', BASE, '-U0'], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 128 * 1024 * 1024,
  })
  const lines = []
  let file = ''
  let newLineNo = 0
  let hunk = -1
  let inHunk = false
  for (const raw of out.split('\n')) {
    if (raw.startsWith('diff --git ')) {
      file = ''
      inHunk = false
      continue
    }
    const header = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw)
    if (header) {
      hunk += 1
      newLineNo = Number(header[1])
      inHunk = true
      continue
    }
    if (!inHunk) {
      // 文件头只在 hunk 之前出现；按 inHunk 判定，避免把内容为 `+++` 的新增行误当文件头
      if (raw.startsWith('+++ b/')) file = raw.slice(6)
      continue
    }
    if (raw.startsWith('+')) {
      lines.push({ file, lineNo: newLineNo, hunk, text: raw.slice(1), untracked: false })
      newLineNo += 1
    }
  }
  return lines
}

/** 未跟踪的新文件整体按新增行计入（git diff 看不到它们，但工作树里的写面同样成立）。 */
function untrackedAddedLines(skipped) {
  const out = execFileSync('git', ['status', '--porcelain', '-uall'], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
  const lines = []
  let seq = 0
  for (const raw of out.split('\n')) {
    if (!raw.startsWith('?? ')) continue
    const file = raw.slice(3)
    if (kindOf(file) === 'data') continue
    let text = ''
    try {
      text = readFileSync(resolve(repoRoot, file), 'utf8')
    } catch {
      skipped.push(`${file}(unreadable)`)
      continue
    }
    if (text.includes('\u0000') || text.length > UNTRACKED_MAX_BYTES) {
      skipped.push(`${file}(binary-or-oversize)`)
      continue
    }
    seq += 1
    const hunk = -seq
    text.split('\n').forEach((line, index) => lines.push({ file, lineNo: index + 1, hunk, text: line, untracked: true }))
  }
  return lines
}

/** 按 hunk（= 文件内连续新增块）分组，驱动注释状态的上下文与跨行续拼。 */
function collectAddedLines() {
  const skippedUntracked = []
  const added = [...gitAddedLines(), ...untrackedAddedLines(skippedUntracked)]
  const groups = new Map()
  for (const line of added) {
    const key = `${line.file}\u0000${line.hunk}`
    const group = groups.get(key)
    if (group === undefined) groups.set(key, [line])
    else group.push(line)
  }
  const collected = { code: [], json: [], stats: { dataLines: 0, untrackedFiles: new Set(), skippedUntracked } }
  for (const group of groups.values()) {
    const file = group[0].file
    const kind = kindOf(file)
    if (kind === 'data') {
      collected.stats.dataLines += group.length
      continue
    }
    if (kind === 'json') {
      for (const line of group) collected.json.push(line)
      continue
    }
    const profile = CODE_SUFFIX_PROFILE.get(suffixOf(file))
    const state = { block: null }
    for (const line of group) {
      collected.code.push({ ...line, code: stripComments(line.text, profile, state) })
      if (line.untracked) collected.stats.untrackedFiles.add(file)
    }
  }
  return collected
}

// ─────────────────────────── 扫描①：sessions 写入面零触碰 ───────────────────────────

/** R1 检查（.githooks/check_pi_direct_write.py）的文件级登记表键集——合成夹具的唯一登记处。
 *  解析失败 / 空表 = fail-closed（由调用方把命中全部按未登记处理）。 */
function registeredFixtureFiles() {
  const files = new Set()
  let src = ''
  try {
    src = readFileSync(resolve(repoRoot, '.githooks/check_pi_direct_write.py'), 'utf8')
  } catch {
    return files
  }
  const start = src.indexOf('ALLOWLIST: dict[str, str] = {')
  if (start === -1) return files
  const end = src.indexOf('\n}\n', start)
  const block = src.slice(start, end === -1 ? undefined : end)
  for (const match of block.matchAll(/^\s{4}"([^"\n]+)":/gm)) files.add(match[1])
  return files
}

/** 命中收集器：同一 file:lineNo 只记一次（首个 via 胜）。 */
function createHitReporter() {
  const hits = []
  const reported = new Set()
  const report = (line, via) => {
    const key = `${line.file}:${line.lineNo}`
    if (reported.has(key)) return
    reported.add(key)
    hits.push({ file: line.file, lineNo: line.lineNo, text: line.text, via })
  }
  return { hits, report }
}

function scanJsonLines(collected, report) {
  for (const line of collected.json) {
    if (sessionsJsonHit(line.text)) report(line, 'json-path-construction')
  }
}

/** 跨行书写的 join：续拼到括号闭合（上限 CONTINUATION_MAX_LINES 行）。 */
function mergeContinuation(code, start, line) {
  let merged = line.code
  for (let extra = 1; extra <= CONTINUATION_MAX_LINES && hasUnclosedCall(merged); extra += 1) {
    const next = code[start + extra]
    if (next === undefined || next.file !== line.file) break
    merged += ' ' + next.code
  }
  return merged
}

function scanCodeLines(collected, report) {
  for (let i = 0; i < collected.code.length; i += 1) {
    const line = collected.code[i]
    if (sessionsCodeHit(line.code)) {
      report(line, 'code-sessions-surface')
      continue
    }
    if (hasUnclosedCall(line.code)) {
      const merged = mergeContinuation(collected.code, i, line)
      if (sessionsPathConstruction(merged)) report(line, 'code-sessions-surface-continuation')
    }
  }
}

function logScanCounts(collected) {
  const commented = collected.code.filter((line) => line.code.trim() !== line.text.trim()).length
  console.log(
    `SESSIONS_SCAN_LINES code=${collected.code.length}(comment-stripped=${commented}) json=${collected.json.length} ` +
      `data-skipped=${collected.stats.dataLines} untracked-files=${collected.stats.untrackedFiles.size}`,
  )
  if (collected.stats.skippedUntracked.length > 0) {
    console.log(`SESSIONS_SCAN_UNTRACKED_SKIPPED ${collected.stats.skippedUntracked.join(', ')}`)
  }
}

function logRegisteredHits(hits, registry, registered) {
  if (hits.length === 0) return
  console.log(`SESSIONS_SCAN_REGISTRY=${registry.size === 0 ? 'UNREADABLE(fail-closed)' : '.githooks/check_pi_direct_write.py ALLOWLIST'} registered-hit(s)=${registered.length}`)
  for (const hit of registered) {
    console.log(`  · registered fixture ${hit.file}:${hit.lineNo} [${hit.via}] ${hit.text.trim().slice(0, 100)}`)
  }
}

/** 有违规时输出前 10 条并返回 true（调用方据此返回 false）。 */
function reportViolations(violations) {
  if (violations.length === 0) return false
  console.error(`SESSIONS_SURFACE_TOUCHED ${violations.length} unregistered added code line(s):`)
  for (const hit of violations.slice(0, 10)) {
    console.error(`  - ${hit.file}:${hit.lineNo} [${hit.via}] ${hit.text.trim().slice(0, 120)}`)
  }
  return true
}

function scanSessionsSurface(collected) {
  console.log('SESSIONS_SCAN_SCOPE=structural(code 内 join/resolve 参数中 agent 与 sessions 同现) ∪ lexical(会话目录符号与会话路径字面量) ∪ json(仅路径构造语法)')
  console.log(`SESSIONS_SCAN_POSITIVE_CONTROL=${sessionsScanSelfTest()}`)

  const registry = registeredFixtureFiles()
  const { hits, report } = createHitReporter()
  scanJsonLines(collected, report)
  scanCodeLines(collected, report)

  const registered = hits.filter((hit) => registry.has(hit.file))
  const violations = hits.filter((hit) => !registry.has(hit.file))
  logScanCounts(collected)
  logRegisteredHits(hits, registry, registered)
  if (reportViolations(violations)) return false
  console.log(`SESSIONS_SURFACE_UNTOUCHED (0 unregistered hit(s), ${registered.length} registered fixture line(s))`)
  return true
}

// ─────────────────────────── 扫描②：runtime 存量白名单 ───────────────────────────

/** runtime 存量会话目录符号触达文件的登记白名单（ADR-0062 合法边界形态登记表）。
 *  新文件出现 = 新写入面接入未登记——先复核语义再登记本表，否则红灯。 */
const SESSIONS_SURFACE_ALLOWLIST = new Set([
  'packages/runtime/src/infra/pi/pi-paths.ts', // SSOT 定义处（会话目录公式本体）
  'packages/runtime/src/infra/pi/spawn-markers.ts', // 注释提及（无调用）
  'packages/runtime/src/infra/pi/session-file-utils.ts', // 只读扫描（scanPiSessions 列目录）
  'packages/runtime/src/infra/logger.ts', // 注释提及（无调用）
  'packages/runtime/src/services/archive/archive-service.ts', // 用户显式归档搬运（archive 设计 D1）
  'packages/runtime/src/services/usage/usage-ingest-service.ts', // 只读统计扫描
  'packages/runtime/src/services/startup-background-init.ts', // 残留备份按龄清理（ADR-0190 白名单③）
  'packages/runtime/src/services/reap-orphan-pi.ts', // 注释提及（无调用）
  'packages/runtime/src/services/session/import-service.ts', // 用户显式 session 导入（导入服务）
  'packages/runtime/src/services/session/session-lifecycle.ts', // 删除级联清理 + fork 文件创建（ADR-0062 登记边界形态）
  'packages/runtime/src/infra/pi/session-residue-cleanup.ts', // 残留清理（sessionsDir 参数承接）
])

function scanRuntimeAllowlist() {
  let grepOut = ''
  try {
    grepOut = execFileSync('grep', ['-rl', SESSIONS_SYMBOL, 'packages/runtime/src', '--include=*.ts'], {
      cwd: repoRoot,
      encoding: 'utf8',
    })
  } catch (error) {
    if (error?.status !== 1) throw error
  }
  const touched = grepOut
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.includes('__tests__') && !line.endsWith('.test.ts'))
    .sort()
  if (touched.length === 0) {
    console.log('SESSIONS_SURFACE_ALLOWLIST_WARN 0 file(s) — 期望 ≥1（会话目录公式 SSOT 定义处），核对 grep 口径是否失效')
  }
  const unregistered = touched.filter((file) => !SESSIONS_SURFACE_ALLOWLIST.has(file))
  if (unregistered.length > 0) {
    console.error(`SESSIONS_SURFACE_UNREGISTERED ${unregistered.length} file(s) — 先复核写点语义并登记 SESSIONS_SURFACE_ALLOWLIST:`)
    for (const file of unregistered) console.error(`  - ${file}`)
    return false
  }
  console.log(`SESSIONS_SURFACE_ALLOWLIST_OK (${touched.length} known files)`)
  return true
}

// ─────────────────────────── 扫描③：零定时器 / 文件监听 ───────────────────────────

const TIMER_WORD_RE = /\bsetTimeout\s*\(|\bsetInterval\s*\(|fs\.watch\s*\(|\bwatchFile\s*\(|fs\.promises\.watch\s*\(/

/** 执行载体分类：product = 运行时产品代码；test-infra = 测试 / 验收基建。
 *  扫描③只判 product——ADR-0190 白名单⑤把 e2e 断言语义超时与 CI/脚本基建等待排除在
 *  「用时间换一致」禁令之外（测试基建非运行时机制）；spec/ = tree-plant 规格基建
 *  （tests.mjs 测试注册 / layers.mjs 层级定义 / probes/ 测试壳，外部 gate.mjs 动态加载），
 *  与 scripts/e2e 同族非运行时产品代码，归 test-infra；扫描①**不**做这种豁免：对会话目录的
 *  写面与执行载体无关，合成夹具走 R1 登记表逐文件登记（见 registeredFixtureFiles）。 */
function carrierOf(file) {
  if (/^(?:scripts|e2e|tests|spec)\//.test(file)) return 'test-infra'
  if (/(?:^|\/)(?:__tests__|__mocks__|e2e|tests)\//.test(file)) return 'test-infra'
  if (/\.(?:test|spec)\.[A-Za-z0-9]+$/.test(file)) return 'test-infra'
  return 'product'
}

function scanTimers(collected) {
  const timed = collected.code.filter((line) => TIMER_WORD_RE.test(line.code))
  // 产品侧 timer 登记表（fail-closed：未登记的产品侧定时器行仍红）。判据 = ADR-0190
  //  禁令域外——红线目标是用时间换状态一致，不是时间本身。登记面两类，逐条注明归类：
  //  ① 展示型时钟（纯展示推进：elapsed / 时长显示）；② ADR-0190 白名单类目内形态
  //  （如③残留文件按龄清理）。等待 / 判死 / 时间窗一致性通道不在登记面（须改设计，
  //  不是登记）；展示型时钟登记须附 main 侧同构范式锚。
  const PRODUCT_TIMER_ALLOWLIST = new Set([
    // workflow 实例页「已运行时长」展示时钟：与 main 侧 WorkflowVizOverlayHost
    //  openTickTimer（now.value = Date.now() 每拍推进显示值）同构，零等待语义。
    'packages/renderer/src/components/panel/workflow-viz/overlay/run/WorkflowInstancePage.vue',
    // workflow 列表页运行中条目时长展示时钟：同 WorkflowInstancePage 范式（展示推进）。
    'packages/renderer/src/components/panel/workflow-viz/overlay/pages/WorkflowListPage.vue',
    // run 详情容器光标/推进位置展示时钟：同 WorkflowInstancePage 范式（展示推进）。
    'packages/renderer/src/components/panel/workflow-viz/overlay/run/RunDetailContainer.vue',
    // 队列堆叠卡离场相位收尾：CLOSE_MS = CSS 离场动画时长（--duration，200ms），动画播完
    // 把 exit 相位卡移出显示镜像——时间只影响视觉相位收尾（与 CSS 动画对齐），无状态
    // 判定 / 终止 / 一致性语义，ADR-0190 禁令域外（己类同族：无终止动作；main 侧同构
    // 范式锚 = useToast 展示时长后自动消失）。
    'packages/renderer/src/composables/panel/useQueueStackCards.ts',
    // 引擎 artifact 残留按龄 GC：.patch 工作树补丁残留按 mtime 龄回收 + 24h 复扫（unref），
    // ADR-0190 白名单③（残留文件按龄清理，戊类保留项）；形态对齐 main 侧
    // apps/electron/main/logs/log-retention.ts startLogRetentionTimer（按龄清理定时器）。
    'packages/subagent-core/src/execution/persistence/engine-artifact-gc.ts',
  ])
  const productHits = timed.filter((line) => carrierOf(line.file) === 'product')
  const productRegistered = productHits.filter((line) => PRODUCT_TIMER_ALLOWLIST.has(line.file))
  const productViolations = productHits.filter((line) => !PRODUCT_TIMER_ALLOWLIST.has(line.file))
  const infraHits = timed.filter((line) => carrierOf(line.file) === 'test-infra')
  if (productRegistered.length > 0) {
    console.log(`TIMER_WATCH_PRODUCT_REGISTERED ${productRegistered.length} line(s) — 展示型时钟登记表命中：`)
    for (const hit of productRegistered) console.log(`  · ${hit.file}:${hit.lineNo} ${hit.text.trim().slice(0, 100)}`)
  }
  if (infraHits.length > 0) {
    console.log(`TIMER_WATCH_TEST_INFRA ${infraHits.length} line(s) — 测试/验收基建，ADR-0190 白名单⑤：`)
    for (const hit of infraHits.slice(0, 10)) console.log(`  · ${hit.file}:${hit.lineNo} ${hit.text.trim().slice(0, 100)}`)
  }
  if (productViolations.length > 0) {
    console.error(`TIMER_WATCH_ADDED ${productViolations.length} added production code line(s):`)
    for (const hit of productViolations.slice(0, 10)) console.error(`  - ${hit.file}:${hit.lineNo} ${hit.text.trim().slice(0, 120)}`)
    return false
  }
  console.log(`TIMER_WATCH_FREE (0 unregistered production timer line(s), ${productRegistered.length} registered display-clock line(s), ${infraHits.length} test-infra line(s) excluded)`)
  return true
}

// ─────────────────────────── 段 4：多端独立 ack 水位（子进程 tsx 模式） ───────────────────────────

/** 两个连接各自持有 ack 水位 / 批锚 / held，互不串。 */
function runCoalescerSection() {
  const subprocess = spawnSync(
    process.execPath,
    ['--import', 'tsx', fileURLToPath(import.meta.url), '--coalescer-probe'],
    { cwd: repoRoot, encoding: 'utf8' },
  )
  process.stdout.write(subprocess.stdout ?? '')
  if (subprocess.stderr) process.stderr.write(subprocess.stderr)
  const ok = subprocess.status === 0 && (subprocess.stdout ?? '').includes('COALESCER_OK')
  if (!ok) console.error(`COALESCER_FAIL exit=${subprocess.status} ${subprocess.error?.message ?? ''}`)
  return ok
}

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

// ─────────────────────────── 编排：四段全跑，最后统一判定 ───────────────────────────

const collected = collectAddedLines()
const sections = [
  ['sessions-surface', scanSessionsSurface(collected)],
  ['runtime-surface-allowlist', scanRuntimeAllowlist()],
  ['timer-watch-free', scanTimers(collected)],
  ['coalescer-per-client-ack', runCoalescerSection()],
]
const failed = sections.filter(([, ok]) => !ok).map(([name]) => name)
console.log(`SECTION_SUMMARY ${sections.map(([name, ok]) => `${name}=${ok ? 'pass' : 'fail'}`).join(' ')}`)
if (failed.length > 0) {
  console.error(`INVARIANTS_FAIL failed section(s): ${failed.join(', ')}`)
  process.exit(1)
}
console.log('INVARIANTS_OK')
