#!/usr/bin/env node
/**
 * no-forged-clock —— 「帧族盖章单点 + 重建禁伪造」机器防线（thinking-time-fix B6 / design.md 非功能设计
 * 「时间盖章的机器防线」行）。
 *
 * 静态扫描 packages/core/src/domain/chat/ 的时间盖章面，锁住「重建、定稿与快照路径禁
 * Date.now() 伪造时间戳」全称句。时间事实唯一产生方 = runtime 帧出站盖章（event-interpreter
 * 的 stampOutboundTimestamp）；core 是纯搬运方。规则（验收任务书 B6 规格逐条落地）：
 *
 *   R1 重建/快照路径硬禁（无豁免）——以下位置出现 Date.now() 即红：
 *     ① store.ts 的 materializeInflightSnapshot / applySnapshotInflightMessages /
 *        mergeInflightToolsIntoPersistent 函数体（快照重建 + 在飞层物化/编排 + 在飞工具
 *        尾窗合并写点——PF-card08-1 补登：切回快照面带「兼容回退」注释的伪造同样硬禁）；
 *     ② store.ts 的定稿重建链（applyFileLogPendingEnd / applyConfirmedEntry /
 *        applyFileLogSnapshot / recordFinalizedThinkingTimes / joinFinalizedThinkingTimes /
 *        applySnapshotPendingWithLocalBubbles / captureTemporaryToolCallTimes /
 *        joinTemporaryToolCallTimes，F11 join 机制所在）；任务书「finalized-rebuild」指
 *        该 store 侧机制，effects/finalized-rebuild.ts 的过程块起止字段同样按本规则硬禁；
 *     ③ apply-entry.ts / apply-entry-convert.ts 的任何代码行（文件头自声明重放纯函数
 *        「不读 Date.now / Math.random」，出现即时钟读取回潮）；
 *     ④ effects/finalized-rebuild.ts 内 Date.now() 赋给过程块起止字段（startTime / endTime）。
 *
 *   R2 live 路径兼容回退放行——其余扫描面（store.ts 其余部分 + effects/ 全部 .ts）的
 *   Date.now()，须满足其一即绿，否则红：
 *     a. 出现处同行 / 上一行 / 紧邻上方连续注释块 / 所在函数的引导注释块 含「兼容回退」
 *        （S1 统一注释后的既定形态：帧戳优先、缺戳回退接收时刻，非主路径）；
 *     b. 命中下方 ALLOWED_STAMP_SITES 放行登记表（逐条附理由）——「创建时刻即事实」族
 *        （用户气泡 / 系统提示行 / 收尾时刻 / 锚点丢失防御物化），设计盖章点对照表
 *        已登记「不改」的行，不属于过程块时间链。
 *
 * 反例自测（每次运行内置）：内存构造违例字符串喂同一 scanFile 断言能红、正例断言能绿，
 * 不落盘任何临时文件。违例输出 file:line + 规则号，exit 1；全绿打印 NO-FORGED-CLOCK PASS，
 * exit 0。扫描只读 Date.now()，`new Date()` 等其他时钟读取不在本防线词表（现行盖章形态
 * 全部经 Date.now()，词表漂移时先扩本文件）。
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..')
const CHAT_DIR = path.join(REPO_ROOT, 'packages/core/src/domain/chat')
const FALLBACK_MARK = '兼容回退'

/** store.ts 内 R1 硬禁函数（快照重建 + 定稿重建 join 链；无豁免——带「兼容回退」注释也红）。 */
const R1_STORE_FUNCTIONS = [
  'materializeInflightSnapshot',
  'applyFileLogPendingEnd',
  'applyConfirmedEntry',
  'applyFileLogSnapshot',
  'recordFinalizedThinkingTimes',
  'joinFinalizedThinkingTimes',
  // [PF-card08-1] 快照合并面漏登写点补齐：待确认层整体替换（F11 join 第 4 重建点所在）、
  // 在飞层物化编排者、在飞工具尾窗合并（MF-B 运行中工具 startTime 写点）——三者均在
  // 重建/快照路径，带「兼容回退」注释的 Date.now() 也必须红（R2 放行不适用于本名单）。
  'applySnapshotPendingWithLocalBubbles',
  'applySnapshotInflightMessages',
  'mergeInflightToolsIntoPersistent',
  // [PF-card03-1] 确认删层捕获/回填链（临时层工具帧戳起止 → 重建产物）：搬运方禁时钟。
  'captureTemporaryToolCallTimes',
  'joinTemporaryToolCallTimes',
]

/**
 * 「创建时刻即事实」放行登记表（key = `文件名::所在函数或 effect key`，逐条附理由）。
 * 这些位置的时间是**新建实体的创建时刻**（无帧可读、无重建语义），不是对既有时间事实的
 * 伪造；与 R1 的「重建路径搬运」、R2 的「live 帧回退」分属三类。新增放行必须在此登记理由。
 */
const ALLOWED_STAMP_SITES = new Map([
  ['store.ts::appendUser', '用户乐观气泡创建：客户端创建时刻即事实（无帧可读），非过程块盖章'],
  ['store.ts::appendSystemNotice', '系统提示行创建：客户端时钟即事实（notice 同族，非过程块）'],
  ['store.ts::appendRespawnNotice', '崩溃恢复横幅创建：客户端时钟即事实，非过程块盖章'],
  ['store.ts::appendSubagentDirective', 'subagent 指令行创建：客户端时钟即事实，非过程块盖章'],
  ['store.ts::attachRunningToolCall', 'subagent entry overlay 建工具行：subagent 帧不在 runtime 出站盖章词表（无帧戳事实可读），创建时刻即事实'],
  ['notice-record.ts::systemNotice', '系统提示行创建：客户端时钟即事实（文件头注释登记该形态）'],
  ['notice-record.ts::piRespawnNotice', '恢复横幅创建：客户端时钟即事实'],
  ['notice-record.ts::skillNotice', 'skill 注入提示行创建：客户端时钟即事实'],
  ['complete-streaming.ts::finalizeAttemptAssistant', '收尾时刻即事实：willRetry 中间失败收尾无对应帧（设计盖章点对照表登记不改）'],
  ['complete-streaming.ts::appendFallbackErrorBubble', '错误气泡收尾时刻即事实（对照表登记不改）'],
  ['finalized-rebuild.ts::rebuildAssistantOnFinalize', '锚点丢失防御物化：entry 时刻优先、缺 entry 时刻回退物化时刻——新建气泡的创建事实（legacy 定稿 join 参考实现，join 起止不含时钟）'],
  ["registry.ts::message.branchSummary", '系统提示行非过程块：帧值（readBranchSummary 的 payload.timestamp）优先、缺戳回退现状（设计盖章点对照表「不改」行，核对登记注释在 handler 上方）'],
])

/** 扫描面：store.ts + apply-entry 两文件 + effects/ 全部 .ts（跳过 __tests__ 与 *.test.ts）。 */
function collectScanFiles() {
  const files = [
    path.join(CHAT_DIR, 'store.ts'),
    path.join(CHAT_DIR, 'apply-entry.ts'),
    path.join(CHAT_DIR, 'apply-entry-convert.ts'),
  ]
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const full = path.join(dir, name)
      if (statSync(full).isDirectory()) {
        if (name === '__tests__') continue
        walk(full)
        continue
      }
      if (!name.endsWith('.ts') || name.endsWith('.test.ts')) continue
      files.push(full)
    }
  }
  walk(path.join(CHAT_DIR, 'effects'))
  return files
}

/** 剥掉行尾 // 注释与字符串外的内容定位；返回 { code, calls }，calls = 代码区 Date.now() 下标。 */
function analyzeLine(line) {
  const calls = []
  let code = ''
  let quote = null
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (quote !== null) {
      code += ch
      if (ch === '\\') {
        const next = line[i + 1]
        if (next !== undefined) { code += next; i++ }
        continue
      }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '\'' || ch === '"' || ch === '`') { quote = ch; code += ch; continue }
    if (ch === '/' && line[i + 1] === '/') break
    if (ch === 'D' && line.slice(i, i + 9) === 'Date.now(') calls.push(i)
    code += ch
  }
  return { code, calls }
}

const isCommentLine = (line) => {
  const t = line.trim()
  return t.startsWith('//') || t.startsWith('/*') || t.startsWith('*')
}

/** 从 from 行（含）向上收集紧邻的连续注释行原文。 */
function commentBlockAbove(lines, from) {
  const out = []
  for (let i = from; i >= 0 && isCommentLine(lines[i]); i--) out.unshift(lines[i])
  return out
}

/** 定位 idx 行上方最近的所属站点（function 名 / const 箭头函数名 / effect 对象键），返回 { name, line }。 */
function siteOf(lines, idx) {
  const patterns = [
    /^\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z0-9_]+)\s*[<(]/,
    /^\s*(?:export\s+)?const\s+([A-Za-z0-9_]+)\s*=\s*(?:async\s*)?\(/,
    /^\s*'([A-Za-z0-9.]+)'\s*:\s*\(/,
  ]
  for (let i = idx - 1; i >= 0; i--) {
    for (const re of patterns) {
      const m = lines[i].match(re)
      if (m !== null) return { name: m[1], line: i }
    }
  }
  return null
}

/** R1 函数体范围（含起止行）；定位失败返回 null。 */
function functionBodyRange(lines, fnName) {
  const head = new RegExp(`^\\s*(?:export\\s+)?(?:async\\s+)?function\\s+${fnName}\\s*\\(`)
  for (let i = 0; i < lines.length; i++) {
    if (!head.test(lines[i])) continue
    let depth = 0
    let started = false
    for (let j = i; j < lines.length; j++) {
      const { code } = analyzeLine(lines[j])
      for (const ch of code) {
        if (ch === '{') { depth += 1; started = true } else if (ch === '}') {
          depth -= 1
          if (started && depth === 0) return { start: i, end: j }
        }
      }
    }
    return { start: i, end: lines.length - 1 } // 括号失衡防御：兜到文件尾
  }
  return null
}

/** 收集 store.ts 内 R1 硬禁函数的行区间（非 store.ts 或定位失败不产区间）。 */
function collectR1Ranges(lines, fileName) {
  const ranges = []
  if (fileName !== 'store.ts') return ranges
  for (const fn of R1_STORE_FUNCTIONS) {
    const range = functionBodyRange(lines, fn)
    if (range !== null) ranges.push({ fn, ...range })
  }
  return ranges
}

/** R1 硬禁判定（无豁免）：命中返回违例，未命中返回 null。 */
function r1ViolationAt(idx, code, zone, isApplyEntry, isFinalizedRebuild) {
  if (isApplyEntry) {
    return { line: idx + 1, rule: 'R1', message: '重放纯函数（apply-entry*）出现 Date.now()——文件头契约「不读 Date.now」被破坏，重放路径禁时钟读取' }
  }
  if (zone !== undefined) {
    return { line: idx + 1, rule: 'R1', message: `重建/快照路径硬禁：${zone.fn} 函数体内出现 Date.now()（搬运方禁伪造，缺值留缺省），无豁免` }
  }
  if (isFinalizedRebuild && /\b(startTime|endTime)\s*:/.test(code)) {
    return { line: idx + 1, rule: 'R1', message: '定稿重建（finalized-rebuild）给过程块起止字段（startTime/endTime）写 Date.now()——join 只搬运 live 事实，禁时钟伪造，无豁免' }
  }
  return null
}

/** R2 live 路径判定：返回放行类目（registry / fallback）与所在站点名（未识别为 null）。 */
function r2DecisionAt(lines, idx, raw, fileName) {
  const site = siteOf(lines, idx)
  const siteName = site === null ? null : site.name
  if (site !== null && ALLOWED_STAMP_SITES.has(`${fileName}::${site.name}`)) {
    return { allowed: 'registry', siteName }
  }
  const docText = site === null ? '' : commentBlockAbove(lines, site.line - 1).join('\n')
  const nearText = [raw, lines[idx - 1] ?? '', ...commentBlockAbove(lines, idx - 1), docText].join('\n')
  if (nearText.includes(FALLBACK_MARK)) {
    return { allowed: 'fallback', siteName }
  }
  return { allowed: null, siteName }
}

/**
 * 单文件扫描（self-test 也走同一入口）：返回违例数组 [{ line, rule, message }] 与放行计数。
 */
function scanFile(relPath, content) {
  const violations = []
  const stats = { checked: 0, fallbackAllowed: 0, registryAllowed: 0 }
  const lines = content.split('\n')
  const fileName = path.basename(relPath)
  const isApplyEntry = fileName === 'apply-entry.ts' || fileName === 'apply-entry-convert.ts'
  const isFinalizedRebuild = fileName === 'finalized-rebuild.ts'
  const r1Ranges = collectR1Ranges(lines, fileName)
  for (let idx = 0; idx < lines.length; idx++) {
    const raw = lines[idx]
    if (isCommentLine(raw)) continue
    const { code, calls } = analyzeLine(raw)
    if (calls.length === 0) continue
    stats.checked += 1
    const zone = r1Ranges.find((r) => idx >= r.start && idx <= r.end)
    const r1 = r1ViolationAt(idx, code, zone, isApplyEntry, isFinalizedRebuild)
    if (r1 !== null) {
      violations.push(r1)
      continue
    }
    // R2：live 路径
    const decision = r2DecisionAt(lines, idx, raw, fileName)
    if (decision.allowed === 'registry') {
      stats.registryAllowed += 1
      continue
    }
    if (decision.allowed === 'fallback') {
      stats.fallbackAllowed += 1
      continue
    }
    violations.push({
      line: idx + 1,
      rule: 'R2',
      message: `live 路径 Date.now() 盖章缺「兼容回退」注释且不在放行登记表（site=${decision.siteName === null ? '未识别' : decision.siteName}）——帧戳优先、缺戳回退接收时刻的形态必须带注释，新建实体时刻放行须登记 ALLOWED_STAMP_SITES`,
    })
  }
  return { violations, stats }
}

/** 内置反例自测：内存构造违例/正例字符串，断言 scanner 能红能绿（不落盘，无临时文件）。 */
function selfTest() {
  const expectRed = (label, relPath, contentLines, rule) => {
    const { violations } = scanFile(relPath, contentLines.join('\n'))
    if (!violations.some((x) => x.rule === rule)) {
      throw new Error(`self-test 失败（反例未红）：${label} — 期望 ${rule} 违例，得到 ${JSON.stringify(violations)}`)
    }
  }
  const expectGreen = (label, relPath, contentLines) => {
    const { violations } = scanFile(relPath, contentLines.join('\n'))
    if (violations.length !== 0) {
      throw new Error(`self-test 失败（正例误红）：${label} — ${JSON.stringify(violations)}`)
    }
  }
  expectRed('R1：materialize 函数体内 Date.now()', 'packages/core/src/domain/chat/store.ts', [
    'function materializeInflightSnapshot(inflight) {',
    '  const rebuilt = { startTime: Date.now(), endTime: Date.now() }',
    '  return rebuilt',
    '}',
  ], 'R1')
  expectRed('R1：定稿 join 链（applyFileLogPendingEnd）内 Date.now()', 'packages/core/src/domain/chat/store.ts', [
    'function applyFileLogPendingEnd(sid, st, payload) {',
    '  const now = Date.now()',
    '  st.pending.set(sid, { timestamp: now })',
    '}',
  ], 'R1')
  // [PF-card08-1] 快照合并面两个漏登写点的反例：带「兼容回退」注释的 Date.now() 在 R1
  // 名单内同样必红（R2 注释放行不适用于重建/快照路径）。
  expectRed('R1：mergeInflightToolsIntoPersistent 带兼容回退注释仍硬禁', 'packages/core/src/domain/chat/store.ts', [
    'function mergeInflightToolsIntoPersistent(st, inflight) {',
    '  // 缺戳回退接收时刻（兼容回退，非主路径）',
    '  const startTime = tool.startTime ?? Date.now()',
    '  return startTime',
    '}',
  ], 'R1')
  expectRed('R1：applySnapshotInflightMessages 带兼容回退注释仍硬禁', 'packages/core/src/domain/chat/store.ts', [
    'function applySnapshotInflightMessages(st, inflight, state) {',
    '  // 兼容回退：快照缺戳时物化当前时刻',
    '  st.inflightMessages = new Map([["k", { timestamp: Date.now() }]])',
    '}',
  ], 'R1')
  expectRed('R1：切回快照待确认层替换（applySnapshotPendingWithLocalBubbles）内 Date.now()', 'packages/core/src/domain/chat/store.ts', [
    'function applySnapshotPendingWithLocalBubbles(st, snapshot, persistent, instanceChanged) {',
    '  st.pending = new Map([["k", { timestamp: Date.now() }]])',
    '}',
  ], 'R1')
  expectRed('R1：apply-entry.ts 任何代码行 Date.now()', 'packages/core/src/domain/chat/apply-entry.ts', [
    'const t = Date.now()',
  ], 'R1')
  expectRed('R1：finalized-rebuild 给 startTime 写 Date.now()', 'packages/core/src/domain/chat/effects/finalized-rebuild.ts', [
    'function joinX(target) {',
    '  return { ...target, startTime: Date.now() }',
    '}',
  ], 'R1')
  expectRed('R2：live 帧回退缺「兼容回退」注释', 'packages/core/src/domain/chat/store.ts', [
    'function handleHintX(sid, st, payload) {',
    '  const stamp = readStamp(payload) ?? Date.now()',
    '  return stamp',
    '}',
  ], 'R2')
  expectGreen('R2：上一行含「兼容回退」放行', 'packages/core/src/domain/chat/store.ts', [
    'function handleHintX(sid, st, payload) {',
    '  // 缺戳回退接收时刻（兼容回退，非主路径）',
    '  const stamp = readStamp(payload) ?? Date.now()',
    '  return stamp',
    '}',
  ])
  expectGreen('R2：函数引导注释块含「兼容回退」放行（takeThinkingStartStamp 形态）', 'packages/core/src/domain/chat/store.ts', [
    '/**',
    ' * 取用序：登记戳 → 帧戳 → 接收时刻。',
    ' * 末级是兼容回退，非主路径（仅旧 runtime / mock 帧缺出站盖章时触发）。',
    ' */',
    'function takeStamp(frameStamp) {',
    '  if (frameStamp !== undefined) return frameStamp',
    '  return Date.now()',
    '}',
  ])
  expectGreen('R2：连续注释块（隔一行）含「兼容回退」放行（delta-batch 形态）', 'packages/core/src/domain/chat/effects/delta-batch.ts', [
    'function ensureBlock(msg, contentIndex, frameStamp) {',
    '  const id = `th-${msg.id}-${contentIndex}`',
    '  // [thinking-time-fix F4] 块起点读帧出站盖章；缺戳回退接收时刻（兼容回退，非主路径——',
    '  // body.subscribe reply 无帧可读，恒走回退）',
    '  const thinking = [...(msg.thinking ?? []), { id, startTime: frameStamp ?? Date.now(), contentIndex }]',
    '  return { thinking }',
    '}',
  ])
  expectGreen('R2：登记表放行（创建时刻即事实族）', 'packages/core/src/domain/chat/effects/complete-streaming.ts', [
    'function finalizeAttemptAssistant(messages, sid) {',
    '  const now = Date.now()',
    '  return now',
    '}',
  ])
  expectGreen('R1 正例：materialize 无时钟读取', 'packages/core/src/domain/chat/store.ts', [
    'function materializeInflightSnapshot(inflight) {',
    '  return { startTime: inflight.startTime, endTime: inflight.endTime }',
    '}',
  ])
}

function main() {
  let selfTestOk = false
  try {
    selfTest()
    selfTestOk = true
  } catch (err) {
    console.error(`SELF-TEST FAIL — ${err instanceof Error ? err.message : String(err)}`)
    process.exit(2)
  }
  console.log('SELF-TEST PASS（反例可红 R1/R2，正例可绿：兼容回退注释 / 引导注释块 / 登记表）')

  const violations = []
  let checked = 0
  let fallbackAllowed = 0
  let registryAllowed = 0
  const scanFiles = collectScanFiles()
  for (const full of scanFiles) {
    const relPath = path.relative(REPO_ROOT, full)
    const { violations: fileViolations, stats } = scanFile(relPath, readFileSync(full, 'utf8'))
    checked += stats.checked
    fallbackAllowed += stats.fallbackAllowed
    registryAllowed += stats.registryAllowed
    for (const v of fileViolations) violations.push({ relPath, ...v })
  }

  if (violations.length > 0) {
    for (const v of violations) console.error(`  FORGED-CLOCK ${v.relPath}:${v.line} [${v.rule}] ${v.message}`)
    console.error(`NO-FORGED-CLOCK FAIL（${violations.length} 处违例，规则见 design.md「时间盖章的机器防线」）`)
    process.exit(1)
  }
  console.log(`NO-FORGED-CLOCK PASS（扫描 ${scanFiles.length} 个文件，Date.now() 调用点 ${checked} 处：兼容回退放行 ${fallbackAllowed}、创建事实登记放行 ${registryAllowed}、R1 硬禁区 0；selfTestOk=${selfTestOk}）`)
}

main()
