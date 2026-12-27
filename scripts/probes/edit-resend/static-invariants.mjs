#!/usr/bin/env node
/**
 * S1 静态不变量扫描（edit-resend acceptance S1）：对相对 --base（缺省 main）改动集的
 * 五条不变量做机器断言。轻量形态：进程内 git 只读 + 源码正则断言，不跑实例、不写工作区
 * （acceptance 执行口径「只读外部事实」；否定性结论只能静态证明——acceptance S1 行）。
 *
 * 哨兵（acceptance.md S1 哨兵表）：
 *   PI_UNTOUCHED                 改动集（git diff --name-only <base>...HEAD）不含 pi 包面：
 *                                pnpm-lock.yaml / 触及 @earendil-works/ 依赖行的
 *                                package.json / patches/ / node_modules/ / apps/electron/resources/pi/
 *   NO_SESSION_TREE_SUBSCRIPTION 改动集中 packages/runtime/src/** 文件非注释代码无
 *                                session_tree 字面量（树回退复用 navigateTree 机制，
 *                                runtime 侧不订阅 session_tree）
 *   NO_NAVIGATE_TREE_RPC         同范围无 navigate_tree 字面量（runtime 不直调该 RPC 名）
 *   NO_TIMER_IN_NEW_PATHS        新增代码路径无定时器与墙钟判定（ADR-0190）：三个整文件
 *                                （edit-resend-orchestrator.ts / session-tree-snapshot.ts /
 *                                host-commands.ts）+ useChat.ts 的 editAndResend 函数体
 *                                无 setTimeout / setInterval / Date.now / timeout 字样
 *   NAV_PROMISE_CHAINED          host-commands.ts 的 navigateTree( 调用点全部带 await
 *                                （D1 写法契约：handler 返回链必须含树变更 promise，
 *                                fire-and-forget 会产生 reply 先于落盘的假阴性）
 *
 * 注释处理（仓内既有检查脚本惯例：strip 注释再匹配，check-quota-call-refresh-static.mjs
 * / .githooks/check-test-blind-wait.mjs 同族）：字符串感知状态机剔除 // 与 /* 块注释，
 * 注释区以等长空白占位（行号可对照）；字符串/模板字面量原样保留——字符串内的命中字面量
 * 仍算代码命中。模板 ${} 插值经 brace 配对整体保留（插值内注释属已知盲区，只可能漏报
 * 不会误报；正则字面量不跟踪，含 // 的正则同前述盲区方向，对本探针词表无现实影响）。
 *
 * useChat.ts 函数体提取（acceptance 措辞「useChat.ts 的 editAndResend 函数体」）：
 * 兼容 function 声明与对象字面量箭头属性两种形态；editAndResendPendingTarget 一并纳入
 * （editAndResend 双态路由的未送达分支被调体，属同一新增代码路径）。
 *
 * 退出码：0 = 五哨兵全 PASS；1 = 任一 FAIL（每条断言一行 PASS/FAIL <哨兵>，acceptance
 * 哨兵约定：任一 FAIL 以非 0 退出）；2 = 探针自身输入故障（git 不可用 / base ref 缺失，
 * 与「检查不通过」可区分，恢复动作见 stderr）。
 * 用法：node scripts/probes/edit-resend/static-invariants.mjs [--base <ref>]
 */

import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')

const argv = process.argv.slice(2)
const baseIdx = argv.indexOf('--base')
const BASE = baseIdx !== -1 && argv[baseIdx + 1] ? argv[baseIdx + 1] : 'main'

const RUNTIME_SRC_PREFIX = 'packages/runtime/src/'
const WHOLE_FILE_PATHS = [
  'packages/runtime/src/services/session/edit-resend-orchestrator.ts',
  'packages/runtime/src/services/session/session-tree-snapshot.ts',
  'extensions/taiji/host-bridge/src/internals/host-commands.ts',
]
const HOST_COMMANDS_PATH = 'extensions/taiji/host-bridge/src/internals/host-commands.ts'
/** NO_TIMER 词表：setTimeout/setInterval/Date.now 调用形态 + timeout 裸词（词边界，
 *  setTimeout 自身不被 timeout 规则二次命中——同一词内无词边界） */
const TIMER_PATTERNS = [
  { re: /\bsetTimeout\s*\(/g, what: 'setTimeout 调用' },
  { re: /\bsetInterval\s*\(/g, what: 'setInterval 调用' },
  { re: /\bDate\.now\s*\(/g, what: 'Date.now 调用（墙钟判定面，ADR-0190）' },
  { re: /\btimeout\b/i, what: 'timeout 字样' },
]

let failed = 0
function report(id, ok, detail) {
  if (!ok) failed += 1
  console.log(`${ok ? 'PASS' : 'FAIL'} ${id}${detail ? `: ${detail}` : ''}`)
}

// ---------- git 只读 ----------

function gitChangedFiles() {
  const out = execFileSync('git', ['-c', 'core.quotePath=false', 'diff', '--name-only', `${BASE}...HEAD`], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
  return out.split('\n').map((s) => s.trim()).filter(Boolean)
}

// ---------- 注释剥离（字符串感知，行号保持） ----------

/** 从 start（引号字符位）跳过整个字符串/模板字面量，返回结束后的下标（模板 ${} 插值
 *  经 findMatchingBrace 整体跳过——插值内容随字符串保留）。 */
function skipString(text, start) {
  const q = text[start]
  let i = start + 1
  while (i < text.length) {
    const c = text[i]
    if (c === '\\') {
      i += 2
      continue
    }
    if (q === '`' && c === '$' && text[i + 1] === '{') {
      // openIdx 必须指向 '{' 本体（i+1）：findMatchingBrace 从该字符起计深度，
      // 指到 '{' 之后会让插值收尾 '}' 把深度打成负数，向文件尾吞掉大段代码
      const close = findMatchingBrace(text, i + 1)
      i = close === -1 ? text.length : close + 1
      continue
    }
    if (c === q) return i + 1
    i++
  }
  return i
}

/** 从 openIdx（'{' 位）做字符串感知的花括号配对，返回匹配 '}' 下标；失配返回 -1。 */
function findMatchingBrace(text, openIdx) {
  let depth = 0
  let i = openIdx
  while (i < text.length) {
    const c = text[i]
    if (c === '"' || c === "'" || c === '`') {
      i = skipString(text, i)
      continue
    }
    if (c === '{') depth += 1
    else if (c === '}') {
      depth -= 1
      if (depth === 0) return i
    }
    i += 1
  }
  return -1
}

/** 引号字符判定（stripComments / 字符串分派共用谓词）。 */
function isQuote(c) {
  return c === '"' || c === "'" || c === '`'
}

/** 行注释占位（cyc 拆分）：从 '//' 位起以空格占位到行尾（不含换行），返回 [占位文本, 新 i]。 */
function blankLineComment(text, i, n) {
  let buf = ''
  while (i < n && text[i] !== '\n') {
    buf += ' '
    i += 1
  }
  return [buf, i]
}

/** 块注释占位（cyc 拆分）：'/*' 与 '*\/' 均等长占位、换行保留，返回 [占位文本, 新 i]。 */
function blankBlockComment(text, i, n) {
  let buf = '  '
  i += 2
  while (i < n && !(text[i] === '*' && text[i + 1] === '/')) {
    buf += text[i] === '\n' ? '\n' : ' '
    i += 1
  }
  if (i < n) {
    buf += '  '
    i += 2
  }
  return [buf, i]
}

/** 剔除 // 与块注释：注释区以等长空白占位（换行保留，行号/列号不变），字符串原样保留。 */
function stripComments(text) {
  let out = ''
  let i = 0
  const n = text.length
  while (i < n) {
    const c = text[i]
    const cc = i + 1 < n ? text[i + 1] : ''
    if (isQuote(c)) {
      const end = skipString(text, i)
      out += text.slice(i, end)
      i = end
      continue
    }
    if (c === '/' && cc === '/') {
      const [buf, next] = blankLineComment(text, i, n)
      out += buf
      i = next
      continue
    }
    if (c === '/' && cc === '*') {
      const [buf, next] = blankBlockComment(text, i, n)
      out += buf
      i = next
      continue
    }
    out += c
    i += 1
  }
  return out
}

/** 命中行号（1 起）+ 行文本（命中处之前的同行内容供 await 前置判定）。 */
function lineContext(text, idx) {
  const lineStart = text.lastIndexOf('\n', idx) + 1
  let lineEnd = text.indexOf('\n', lineStart)
  if (lineEnd === -1) lineEnd = text.length
  return { line: text.slice(0, idx).split('\n').length, text: text.slice(lineStart, lineEnd) }
}

/** 词表全文扫描：返回 [{line, text, what}]（命中清单，空 = 通过）。
 *  强制补 g 标志：exec + lastIndex 推进只对全局正则生效，漏 g 会在命中时死循环。 */
function scanPatterns(stripped, patterns) {
  const hits = []
  for (const p of patterns) {
    const flags = p.re.flags.includes('g') ? p.re.flags : p.re.flags + 'g'
    const re = new RegExp(p.re.source, flags)
    let m
    while ((m = re.exec(stripped))) {
      const ctx = lineContext(stripped, m.index)
      hits.push({ line: ctx.line, text: ctx.text.trim(), what: p.what })
      re.lastIndex = m.index + 1
    }
  }
  return hits
}

/** 提取 edit-resend 新增代码路径的函数体文本（function 声明形态；对象字面量箭头属性形态单独处理）。
 *  扫描面 = editAndResend* 全族 + wave-1 新增模块级 helper（P-07-7 扫描面扩大）。
 *  返回 [{name, line, text}]。 */
const SCAN_FUNCTION_NAMES = 'editAndResend\\w*|refetchHistoryBestEffort'
function extractFunctionDeclarations(stripped) {
  const bodies = []
  const re = new RegExp(`(?:async\\s+)?function\\s+(${SCAN_FUNCTION_NAMES})\\s*\\(`, 'g')
  let m
  while ((m = re.exec(stripped))) {
    const open = stripped.indexOf('{', m.index + m[0].length)
    if (open === -1) continue
    const close = findMatchingBrace(stripped, open)
    if (close === -1) continue
    bodies.push({ name: m[1], line: lineContext(stripped, m.index).line, text: stripped.slice(open, close + 1) })
  }
  return bodies
}

/** 对象字面量箭头属性形态（renderer useChat.ts 端口装配行）：editAndResend: (...) => …，
 *  从属性行收到达括号深度 0 且以 ',' 收尾的行为止。 */
function extractArrowProperties(stripped) {
  const bodies = []
  const lines = stripped.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^\s*(editAndResend\w*)\s*:/)
    if (!m) continue
    let depth = 0
    let text = ''
    for (let j = i; j < lines.length; j++) {
      text += (text ? '\n' : '') + lines[j]
      for (const c of lines[j]) {
        if (c === '(' || c === '[' || c === '{') depth += 1
        else if (c === ')' || c === ']' || c === '}') depth -= 1
      }
      const tail = lines[j].trimEnd()
      if (depth <= 0 && (tail.endsWith(',') || tail.endsWith('}'))) break
    }
    bodies.push({ name: m[1], line: i + 1, text })
  }
  return bodies
}

// ---------- 哨兵断言 ----------

function packageJsonTouchesPi(rel) {
  let diff
  try {
    diff = execFileSync('git', ['-c', 'core.quotePath=false', 'diff', `${BASE}...HEAD`, '--', rel], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    })
  } catch {
    return true // 读不出 diff 时保守判为触碰（fail-closed）
  }
  return diff.split('\n').some((l) => /^[+-]/.test(l) && !/^(\+\+\+|---)/.test(l) && l.includes('@earendil-works/'))
}

function checkPiUntouched(changed) {
  const offenders = changed.filter((p) => {
    const base = p.split('/').pop()
    if (base === 'pnpm-lock.yaml') return true
    if (base === 'package.json') return packageJsonTouchesPi(p)
    if (p === 'patches' || p.startsWith('patches/')) return true
    if (p === 'node_modules' || p.startsWith('node_modules/') || p.includes('/node_modules/')) return true
    if (p.startsWith('apps/electron/resources/pi/')) return true
    return false
  })
  report(
    'PI_UNTOUCHED',
    offenders.length === 0,
    offenders.length === 0
      ? `改动集 ${changed.length} 个文件，pi 包面（lockfile / @earendil-works 依赖行 / patches / node_modules / resources/pi）零改动`
      : `pi 包面出现改动：${offenders.join(', ')}`,
  )
}

function checkNoLiterals(changed, literal, sentinel) {
  const scope = changed.filter((p) => p.startsWith(RUNTIME_SRC_PREFIX))
  const hits = []
  for (const rel of scope) {
    // 已删除/改名离场的旧路径（diff --name-only 含旧名）：不存在即无可扫源码，跳过
    if (!existsSync(resolve(REPO_ROOT, rel))) continue
    let src
    try {
      src = readFileSync(resolve(REPO_ROOT, rel), 'utf8')
    } catch (e) {
      hits.push({ line: 0, text: `读取失败 ${rel}: ${e instanceof Error ? e.message : String(e)}`, what: literal })
      continue
    }
    for (const h of scanPatterns(stripComments(src), [{ re: new RegExp(literal, 'g'), what: literal }])) {
      hits.push({ line: h.line, text: `${rel}:${h.line} ${h.text}`, what: h.what })
    }
  }
  report(
    sentinel,
    hits.length === 0,
    hits.length === 0
      ? `packages/runtime/src/** 改动集 ${scope.length} 个文件非注释代码无 ${literal} 字面量`
      : `非注释代码命中 ${literal}：${hits.map((h) => h.text).join(' | ')}`,
  )
}

function checkNoTimerInNewPaths(changed) {
  const hits = []
  const scanned = []
  for (const rel of WHOLE_FILE_PATHS) {
    let src
    try {
      src = readFileSync(resolve(REPO_ROOT, rel), 'utf8')
    } catch {
      hits.push({ line: 0, text: `${rel} 不存在（新增代码路径清单与磁盘失配，恢复动作：核对 WHOLE_FILE_PATHS 与实际交付文件）`, what: '文件缺失' })
      continue
    }
    scanned.push(rel)
    for (const h of scanPatterns(stripComments(src), TIMER_PATTERNS)) {
      hits.push({ line: h.line, text: `${rel}:${h.line} ${h.text}`, what: h.what })
    }
  }
  const useChatFiles = changed.filter((p) => p.split('/').pop() === 'useChat.ts')
  for (const rel of useChatFiles) {
    const stripped = stripComments(readFileSync(resolve(REPO_ROOT, rel), 'utf8'))
    const bodies = [...extractFunctionDeclarations(stripped), ...extractArrowProperties(stripped)]
    for (const b of bodies) {
      for (const h of scanPatterns(b.text, TIMER_PATTERNS)) {
        hits.push({ line: h.line, text: `${rel}:${b.line} 函数 ${b.name} 内 ${h.text}`, what: h.what })
      }
    }
    scanned.push(`${rel} editAndResend* 函数体 ×${bodies.length}`)
  }
  report(
    'NO_TIMER_IN_NEW_PATHS',
    hits.length === 0,
    hits.length === 0
      ? `新增代码路径无 setTimeout/setInterval/Date.now/timeout（扫描：${scanned.join(' + ') || '无'}）`
      : `命中：${hits.map((h) => h.text).join(' | ')}`,
  )
}

function checkNavPromiseChained() {
  let src
  try {
    src = readFileSync(resolve(REPO_ROOT, HOST_COMMANDS_PATH), 'utf8')
  } catch (e) {
    report('NAV_PROMISE_CHAINED', false, `${HOST_COMMANDS_PATH} 读取失败：${e instanceof Error ? e.message : String(e)}`)
    return
  }
  const stripped = stripComments(src)
  const callRe = /\bnavigateTree\s*\(/g
  const calls = []
  let m
  while ((m = callRe.exec(stripped))) {
    const ctx = lineContext(stripped, m.index)
    calls.push({ idx: m.index, line: ctx.line, before: ctx.text.slice(0, ctx.text.indexOf('navigateTree')) })
    callRe.lastIndex = m.index + 1
  }
  if (calls.length === 0) {
    report('NAV_PROMISE_CHAINED', false, `${HOST_COMMANDS_PATH} 非注释代码未找到 navigateTree 调用（调用点消失 = 契约面变更，恢复动作：核对 host-commands.ts 实际形态）`)
    return
  }
  const naked = calls.filter((c) => !/\bawait\b/.test(c.before))
  report(
    'NAV_PROMISE_CHAINED',
    naked.length === 0,
    naked.length === 0
      ? `${HOST_COMMANDS_PATH} 的 ${calls.length} 处 navigateTree 调用全部带 await（第 ${calls.map((c) => c.line).join('/')} 行）`
      : `第 ${naked.map((c) => c.line).join('/')} 行 navigateTree 调用未带 await（D1 写法契约：handler 返回链必须含树变更 promise）`,
  )
}

// ---------- main ----------

function main() {
  let changed
  try {
    changed = gitChangedFiles()
  } catch (e) {
    console.error(`[static-invariants] git diff ${BASE}...HEAD --name-only 执行失败：${e instanceof Error ? e.message : String(e)}`)
    console.error('  恢复动作：在任务仓根执行，并确认 --base 指向存在的 ref（如 node scripts/probes/edit-resend/static-invariants.mjs --base main）')
    process.exit(2)
  }
  checkPiUntouched(changed)
  checkNoLiterals(changed, 'session_tree', 'NO_SESSION_TREE_SUBSCRIPTION')
  checkNoLiterals(changed, 'navigate_tree', 'NO_NAVIGATE_TREE_RPC')
  checkNoTimerInNewPaths(changed)
  checkNavPromiseChained()
  if (failed > 0) {
    console.error(`[static-invariants] result: FAIL（${failed} 条哨兵未过，明细见上方 FAIL 行）`)
    process.exit(1)
  }
  console.log('[static-invariants] result: PASS')
}

main()
