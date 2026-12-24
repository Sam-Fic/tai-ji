#!/usr/bin/env node
/**
 * check-test-blind-wait.mjs — 测试盲等形态检查（CPU 并发时序偶发防再发）。
 *
 * 拦什么：
 *   通用规则（全仓测试文件，且文件不含 useFakeTimers）——「sleep 固定毫秒后断言异步效果」：
 *     1. await new Promise((r) => setTimeout(r, N))，N >= 50
 *     2. sleep(N) / delay(N) / waitForMs(N)，N >= 50
 *   严格规则（packages/runtime/** 测试文件；CHECK_BLIND_WAIT_STRICT=1 时对所有文件生效）——
 *   2026-12-23 runtime 等待全面事件化后的防回潮：
 *     A. 任何 await new Promise(... setTimeout(...))（delay 字面量 0 除外，宏任务让渡允许）
 *     B. sleep(N)/delay(N)/waitForMs(N)/sleepReal(N)（N 非 0 字面量，含变量形式）
 *     C. vi.waitFor(...) 未传第二参数（默认 interval=50ms）、或 interval 缺失/大于 2
 *   判定意图：事件驱动（等帧到达/回执/子进程事件/mock 调用/Promise 落定）为唯一标准形态；
 *   确无确定性信号时才允许短间隔轮询，且必须显式写 `{ interval: 1 }`（≤2）。
 *
 * 范围外：仓根 e2e/（Playwright 真机 真实进程层，其盲等治理另行安排）；行内 // 注释后缀剥除后
 * 匹配（防注释文字误报）。字符串字面量不做精细解析，可能漏报（不误报）。
 *
 * 用法：
 *   node .githooks/check-test-blind-wait.mjs <file...>   # pre-commit：只查传入文件
 *   node .githooks/check-test-blind-wait.mjs             # 无参：全仓扫描（CI / 手动）
 *
 * 豁免：BLIND_WAIT_EXEMPT（下方登记表，唯一登记处，逐条附理由）——仅限「没有确定性信号、
 * 只能真实等待」的文件（真 fs.watch/真 TCP/跨进程锁窗/mtime 等）。新增须先确认不是盲等。
 *
 * 规则正反例：docs/TEST-STRATEGY.md「异步等待写法」节。
 */
import { readFileSync } from 'node:fs'
import { execSync } from 'node:child_process'
import { isAbsolute, join, relative } from 'node:path'
// L6 后缀统一：测试文件判定正则单源自 scripts/test-file-patterns.mjs（与 vitest 默认
// include 全集对齐；本文件旧正则 /\.(test|spec)\.tsx?$/ 漏 .mjs/.cjs/.js 系后缀）
import { TEST_FILE_RE } from '../scripts/test-file-patterns.mjs'

/** 文件级豁免登记表（唯一登记处）：路径 → 理由。新增逐条附理由，禁止整类放宽。 */
const BLIND_WAIT_EXEMPT = {
  // waitFor helper：每轮先查条件再 sleep，超时预算 + flake 归因注释——仓内条件轮询标准形态
  'apps/electron/main/test/updater.test.ts': 'waitFor helper 条件轮询间隔（updater-script-integration 并入产物后随迁，round5-g）',
  'apps/electron/main/test/updater.e2e.test.ts': 'waitFor helper 条件轮询间隔（e2e 三段拆分随迁，同 updater.test.ts 先例）',
  // WS 心跳真实间隔（跨多个节拍保活断言）+ pre-auth 负向断言分片采样（TEST-STRATEGY 异步等待写法）
  'packages/runtime/src/transport/__tests__/connection-manager.test.ts':
    '心跳真实间隔等待 + （无完成信号）负向断言 5×10ms 分片采样',
  // observe 否定断言无确定性完成信号：fire-and-forget notification 后的 10ms 微任务让渡
  // （D2-2 observe notification 用例，原 domains-bundle 同族）
  'packages/runtime/src/services/plugin-service/__tests__/plugin.part4.real.test.ts':
    '10ms fire-and-forget 微任务让渡（observe 否定断言无确定性完成信号）',
  // LC-C1 用 1ms 间隔制造真实 worker 线程交错（跨线程回复到达时机无确定性信号，
  // 不得序列化轮次——否则失去竞态测试意义）；同文件其他等待已事件化
  'packages/runtime/src/services/__tests__/services-misc.part18.real.test.ts':
    'LC-C1 1ms 间隔制造真实 worker 线程交错（跨线程回复时机无确定性信号）',
  // 真 fs.watch：挂载完成无 ready 事件（挂载前事件丢失需重注入轮询）；删/置换后拆
  // watcher 也无回调信号，只能条件轮询
  'packages/runtime/src/services/__tests__/file-live-fs.integration.test.ts':
    '真 fs.watch 无 ready/拆 watcher 信号，需重注入式条件轮询（集成门控）',
}

// 形态 1：resolve 形态盲等（反向引用保证 resolve 变量与 setTimeout 首参一致）
const RESOLVE_WAIT_RE =
  /await\s+new\s+Promise(?:<[^>(]*)?\(\s*\(?([A-Za-z_$][\w$]*)\)?\s*=>\s*setTimeout\(\s*\1\s*,\s*(\d+)\s*\)/
// 形态 2：毫秒级 helper 盲等调用
const HELPER_WAIT_RE = /\b(?:sleep|delay|waitForMs)\(\s*(\d+)\s*\)/
const BLIND_WAIT_MIN_MS = 50

const STRICT_SCOPE_PREFIX = 'packages/runtime/'

/** 找 `vi.waitFor(` 的全部调用：返回每处的行号与是否满足「有 options 且 interval <= 2」。 */
function findViWaitForViolations(src) {
  const out = []
  const re = /\bvi\.waitFor\s*\(/g
  let m
  while ((m = re.exec(src)) !== null) {
    const start = m.index + m[0].length - 1 // '(' 的位置
    let depth = 0
    let end = src.length
    let inSingle = false
    let inDouble = false
    let inTemplate = false
    let inBlockComment = false
    let inLineComment = false
    for (let i = start; i < src.length; i++) {
      const c = src[i]
      const n = src[i + 1]
      if (inLineComment) {
        if (c === '\n') inLineComment = false
        continue
      }
      if (inBlockComment) {
        if (c === '*' && n === '/') { inBlockComment = false; i++ }
        continue
      }
      if (inSingle) { if (c === '\\') i++; else if (c === "'") inSingle = false; continue }
      if (inDouble) { if (c === '\\') i++; else if (c === '"') inDouble = false; continue }
      if (inTemplate) { if (c === '\\') i++; else if (c === '`') inTemplate = false; continue }
      if (c === '/' && n === '/') { inLineComment = true; i++; continue }
      if (c === '/' && n === '*') { inBlockComment = true; i++; continue }
      if (c === "'") { inSingle = true; continue }
      if (c === '"') { inDouble = true; continue }
      if (c === '`') { inTemplate = true; continue }
      if (c === '(' || c === '[' || c === '{') depth++
      else if (c === ')' || c === ']' || c === '}') {
        depth--
        if (depth === 0) { end = i; break }
      }
    }
    const callText = src.slice(start + 1, end)
    // 顶层逗号：分离第一参（callback）与第二参（options）
    let d = 0, commaAt = -1
    let s1 = false, s2 = false, tpl = false
    for (let i = 0; i < callText.length; i++) {
      const c = callText[i]
      if (s1) { if (c === '\\') i++; else if (c === "'") s1 = false; continue }
      if (s2) { if (c === '\\') i++; else if (c === '"') s2 = false; continue }
      if (tpl) { if (c === '\\') i++; else if (c === '`') tpl = false; continue }
      if (c === "'") { s1 = true; continue }
      if (c === '"') { s2 = true; continue }
      if (c === '`') { tpl = true; continue }
      if (c === '(' || c === '[' || c === '{') d++
      else if (c === ')' || c === ']' || c === '}') d--
      else if (c === ',' && d === 0) { commaAt = i; break }
    }
    const line = src.slice(0, m.index).split('\n').length
    if (commaAt === -1) {
      out.push({ line, kind: 'waitFor-options', text: `vi.waitFor 未传 options（默认 50ms 轮询）` })
      continue
    }
    const options = callText.slice(commaAt + 1)
    const intervalMatch = options.match(/\binterval\s*:\s*(\d+)/)
    if (!intervalMatch) {
      out.push({ line, kind: 'waitFor-options', text: `vi.waitFor options 缺 interval（默认 50ms 轮询）` })
    } else if (Number(intervalMatch[1]) > 2) {
      out.push({ line, kind: 'waitFor-interval', text: `vi.waitFor interval=${intervalMatch[1]}ms（要求 <=2 或改事件等待）` })
    }
  }
  return out
}

function scanFile(relPath, absPath) {
  const key = relPath.replaceAll('\\', '/')
  if (BLIND_WAIT_EXEMPT[key]) return []
  const src = readFileSync(absPath, 'utf8')
  const strict = key.startsWith(STRICT_SCOPE_PREFIX) || process.env.CHECK_BLIND_WAIT_STRICT === '1'
  const hits = []
  const lines = src.split('\n')
  if (!strict && src.includes('useFakeTimers(')) return [] // 通用规则：假时钟文件跳过
  lines.forEach((line, i) => {
    const code = line.split('//')[0] // 剥行内注释后缀，防注释文字里的形态示例误报
    if (!strict) {
      for (const [re, msGroup] of [[RESOLVE_WAIT_RE, 2], [HELPER_WAIT_RE, 1]]) {
        const m = code.match(re)
        if (m && Number(m[msGroup]) >= BLIND_WAIT_MIN_MS) {
          hits.push({ line: i + 1, ms: Number(m[msGroup]), text: line.trim().slice(0, 120) })
          break
        }
      }
      return
    }
    // 严格规则 A：任何 await new Promise(...setTimeout(...))，delay 字面量 0 除外
    if (/await\s+new\s+Promise/.test(code) && /setTimeout\s*\(/.test(code)) {
      const dm = code.match(/setTimeout\s*\([^,]+,\s*([^)]+)\)/)
      const delayRaw = dm ? dm[1].trim() : ''
      const isZero = /^0+$/.test(delayRaw)
      if (!isZero) {
        hits.push({ line: i + 1, ms: delayRaw ? Number(delayRaw) || delayRaw : '?', text: line.trim().slice(0, 120) })
        return
      }
    }
    // 严格规则 B：sleep/delay/waitForMs/sleepReal 调用（允许显式 0）
    const hm = code.match(/\b(?:sleep|delay|waitForMs|sleepReal)\s*\(\s*([^,)]+)/)
    if (hm) {
      const raw = hm[1].trim()
      if (!/^0+$/.test(raw)) {
        hits.push({ line: i + 1, ms: Number(raw) || raw, text: line.trim().slice(0, 120) })
        return
      }
    }
  })
  if (strict) {
    for (const v of findViWaitForViolations(src)) {
      hits.push({ line: v.line, ms: v.kind === 'waitFor-interval' ? 'interval' : 'default', text: v.text })
    }
  }
  return hits
}

function collectAllTestFiles() {
  const out = execSync('git ls-files', { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  return out.split('\n').filter((f) => TEST_FILE_RE.test(f))
}

const args = process.argv.slice(2).filter(Boolean)
// 仓根 e2e/ = Playwright 真机 真实进程层域，不在本检查范围（见文件头「范围外」）
const files = (args.length > 0 ? args : collectAllTestFiles())
  .filter((f) => TEST_FILE_RE.test(f))
  .filter((f) => !f.replaceAll('\\', '/').startsWith('e2e/'))

const failures = []
for (const rel of files) {
  const abs = isAbsolute(rel) ? rel : join(process.cwd(), rel)
  // 豁免表 key 是仓根相对路径——绝对路径输入规范化回 cwd 相对形态再查表
  const relKey = isAbsolute(rel) ? relative(process.cwd(), rel) : rel
  let hits
  try {
    hits = scanFile(relKey, abs)
  } catch {
    continue // 文件已删除或不可读（staged 列表与磁盘竞态），跳过
  }
  for (const h of hits) failures.push({ file: relKey, ...h })
}

if (failures.length > 0) {
  console.error(`[check-test-blind-wait] 命中 ${failures.length} 处盲等/轮询形态：`)
  for (const f of failures) {
    const label = typeof f.ms === 'number' ? `${f.ms}ms` : String(f.ms)
    console.error(`  ${f.file}:${f.line}  (${label})  ${f.text}`)
  }
  console.error('[FIX] 盲等在 CPU 忙时偶发假红（事件循环延迟吃掉余量，断言先于条件成立执行）。改法：')
  console.error('[FIX]   有确定性信号（事件/回调/mock 调用/子进程事件/文件出现）→ 直接 await 该信号')
  console.error('[FIX]   条件轮询无信号（负向断言等）→ vi.waitFor(() => expect(条件).toBe(...), { interval: 1 })')
  console.error('[FIX]   定时器驱动逻辑（debounce/throttle）→ vi.useFakeTimers + advanceTimersByTimeAsync')
  console.error('[FIX] 确属「无确定性信号、只能真实等待」→ 在本脚本 BLIND_WAIT_EXEMPT 登记路径与理由')
  console.error('[FIX] 规则正反例见 docs/TEST-STRATEGY.md「异步等待写法」节')
  process.exit(1)
}
console.log(`[check-test-blind-wait] 通过（检查 ${files.length} 个测试文件）`)
