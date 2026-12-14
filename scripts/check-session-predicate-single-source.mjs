#!/usr/bin/env node
// scripts/check-session-predicate-single-source.mjs
//
// 会话列表行谓词单源防线（E 程序 G8/M3：判据字面模式跨包扫描，副本即红）。
//
// 规则本体（代码单源）：
//   packages/shared/src/session-list-predicates.ts —— isSessionListRunning /
//   hasPendingUiAsk / isSubagentRecordRunning（本体 = @zhushanwen/extension-protocol
//   subagent-projection/predicates.ts isRunningProjection，经 shared re-export 供
//   runtime/core/双壳消费）+ isWorkflowRecordRunning + deriveSessionListStatus。
//
// 拦截的副本形态（strip 注释后的可执行代码行）：
//   P1 subagent 运行判据字面：`status === 'running'` 与 `stopReason === undefined`
//      同行（历史漂移事故本体——桌面 isRunningProjection 与移动 shell 内联手抄双副本）；
//   P2 列表行计数判据字面：`runningSubagents ?? 0` / `runningWorkflows ?? 0` /
//      `pendingUiRequests ?? 0`（列表行三段谓词的本体拆字——离开 shared 出现即第二判定源）；
//   P3 status 合成同式：`? 'active'` 三元（deriveSessionListStatus 的本体拆字——注册表/
//      扫描路径各自合成即同式双写回归）。
//
// 白名单（每条附理由；退役条件到点即删行收紧）：
//   - packages/extension-protocol/.../predicates.ts：P1 判据本体定义点（M3 修正后落位——
//     extension-protocol 禁依赖 private 包 @taiji/shared，方向取 shared re-export）。
//   - packages/shared/src/session-list-predicates.ts：re-export + 列表谓词定义点。
//   - packages/mobile-renderer/src/shell/subagent-records.ts：存量双副本（P1 ×2）——
//     Phase 2 branch-client（mobile 列表行切 shared 谓词）落地时删除改引 shared，本白
//     名单行随之退役；在册期间新副本在别处出现仍然拦截。
//
// 运行：node scripts/check-session-predicate-single-source.mjs
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'

const ROOT = new URL('..', import.meta.url).pathname.replace(/\/$/, '')

/** strip 注释（行/块）与模板字符串内容——只对可执行代码判定。 */
function stripCommentsAndStrings(src) {
  let out = ''
  let i = 0
  let inBlock = false
  let inLine = false
  let quote = null
  while (i < src.length) {
    const ch = src[i]
    const next = src[i + 1]
    if (inBlock) {
      if (ch === '*' && next === '/') { inBlock = false; i += 2; out += ' ' } else i += 1
      continue
    }
    if (inLine) {
      if (ch === '\n') { inLine = false; out += ch }
      i += 1
      continue
    }
    if (quote !== null) {
      if (ch === '\\') { i += 2; continue }
      if (ch === quote) quote = null
      out += ' '
      i += 1
      continue
    }
    if (ch === '/' && next === '*') { inBlock = true; i += 2; out += ' '; continue }
    if (ch === '/' && next === '/') { inLine = true; i += 2; continue }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; out += ch; i += 1; continue }
    out += ch
    i += 1
  }
  return out
}

const SCAN_ROOTS = [
  'packages/runtime/src',
  'packages/shared/src',
  'packages/core/src',
  'packages/renderer/src',
  'packages/mobile-renderer/src',
  'packages/ui/src',
  'packages/extension-protocol/src',
  'extensions',
]

const P1_WHITELIST = new Set([
  'packages/extension-protocol/src/extensions/subagent-projection/predicates.ts',
  'packages/shared/src/session-list-predicates.ts',
  // 存量双副本（P1 ×2）——Phase 2 branch-client 落地（mobile 列表行切 shared 谓词）时
  // 删除改引 shared，本行白名单随之退役。
  'packages/mobile-renderer/src/shell/subagent-records.ts',
])
const P2_WHITELIST = new Set([
  'packages/shared/src/session-list-predicates.ts',
])
const P3_WHITELIST = new Set([
  'packages/shared/src/session-list-predicates.ts',
  // derive-status 页头 9 态派生层（F13 显式不做表登记：页头相位 ≠ 列表行谓词）；
  // occupancy 生成档覆盖分支（E3，Phase 2 branch-e3）合法消费 'active' 词。
  'packages/core/src/domain/chat/derive-status.ts',
])

function collectTsFiles(dir, out = []) {
  let entries
  try {
    entries = readdirSync(dir)
  } catch {
    return out
  }
  for (const name of entries) {
    if (name === 'node_modules' || name === 'dist' || name === 'test-results' || name === '__tests__') continue
    const full = join(dir, name)
    let st
    try {
      st = statSync(full)
    } catch {
      continue
    }
    if (st.isDirectory()) collectTsFiles(full, out)
    else if (name.endsWith('.ts') && !/\.(test|spec)\.ts$/.test(name) && !name.endsWith('.d.ts')) out.push(full)
  }
  return out
}

const errors = []
for (const root of SCAN_ROOTS) {
  for (const file of collectTsFiles(join(ROOT, root))) {
    const rel = relative(ROOT, file).split(sep).join('/')
    const lines = stripCommentsAndStrings(readFileSync(file, 'utf8')).split('\n')
    lines.forEach((line, i) => {
      const n = i + 1
      // P1：subagent 运行判据字面（同行双条件）
      if (line.includes(`status === 'running'`) && line.includes('stopReason === undefined') && !P1_WHITELIST.has(rel)) {
        errors.push(`[P1 subagent 运行判据副本] ${rel}:${n} —— 判据本体单点 = extension-protocol isRunningProjection（taiji 侧经 @taiji/shared isSubagentRecordRunning 消费）`)
      }
      // P2：列表行计数判据拆字
      for (const field of ['runningSubagents', 'runningWorkflows', 'pendingUiRequests']) {
        if (line.includes(`${field} ?? 0`) && !P2_WHITELIST.has(rel)) {
          errors.push(`[P2 列表行计数判据副本] ${rel}:${n} —— 谓词本体 = @taiji/shared session-list-predicates（isSessionListRunning / hasPendingUiAsk）`)
        }
      }
      // P3：status 合成同式（'active' 三元）
      if (line.includes(`? 'active'`) && !P3_WHITELIST.has(rel)) {
        errors.push(`[P3 status 合成同式副本] ${rel}:${n} —— 合成本体 = @taiji/shared deriveSessionListStatus（registry/scanner 双路径同源）`)
      }
    })
  }
}

if (errors.length > 0) {
  console.error('[check-session-predicate-single-source] FAIL:')
  for (const e of errors) console.error('  - ' + e)
  process.exit(1)
}
console.log('[check-session-predicate-single-source] OK（判据字面零第二副本）')
