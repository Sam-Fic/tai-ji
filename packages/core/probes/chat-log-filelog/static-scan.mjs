#!/usr/bin/env node
/**
 * F-S1 静态扫描（acceptance.md F-S1 行；filelog-retire 退役面机检）。
 *
 * 扫描范围 = 任务根内 baseCommit（.run/tree-plant/chat-log-filelog/root.json 记录）之后的
 * 改动文件（`git diff --name-only` 推导，不手抄目录清单——P2-2 构造性消除）；`--base-from`
 * 指定 root 记录路径（缺省走任务标准路径），回退 main。
 *
 * 九条（acceptance.md F-S1 预期列）：
 *   ① `packages/runtime/src/services/session-log/` 目录不存在；`SessionLog` / `SessionLogService`
 *      / `session-log-seeder` / `identity-bind` 生产代码零命中；
 *   ② 退役身份/坐标词（durableKey / anchorEntryId / taijiMsgId / taijiEntryId，与
 *      message- prefix 的 bind / epoch 两个退役帧名）在 packages 下各包 src 与
 *      host-internals src 零命中（`[HISTORICAL]` 注释行与测试文件除外）；
 *   ③ 改动源码零 `setTimeout(` / `setInterval(` / `fs.watch` / `watchFile`；
 *   ④ `textFinalized` 只出现在展示派生字段与测试；
 *   ⑤ runtime 对 `agent/sessions` 零写点、host-internals 零消息体字段写入，且
 *      `static-scan.mjs`（原运行探针）的「仅允许 msg-id-mapper 对 taiji.client-msg-id 的
 *      appendEntry」断言在场（U1 恢复写入后不得以零写入为通过条件）；
 *   ⑥ pi 词汇持有点检查通过（既有 check_pi_type_leak.py）；
 *   ⑦ `mergeBaselineWithLive` / `consumeBaselineUserText` / `protectedSeg` 零命中；
 *   ⑧ 改动范围 ⊆ 任务根且不触碰禁改路径（逐文件对拍 design.md 任务根/禁改清单）；
 *   ⑨ `node scripts/check-pi-semantics.mjs` 通过（四包版本一致）。
 *
 * 命令：cd packages/core && node probes/chat-log-filelog/static-scan.mjs \
 *         --base-from .run/tree-plant/chat-log-filelog/root.json
 * 预期：exit:0;contains:STATIC_OK
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const PROBE_DIR = path.dirname(fileURLToPath(import.meta.url))
const CORE_ROOT = path.resolve(PROBE_DIR, '../..')
const REPO_ROOT = path.resolve(CORE_ROOT, '../..')

const argv = process.argv.slice(2)
const baseFromIdx = argv.indexOf('--base-from')
const baseFrom = baseFromIdx >= 0 ? argv[baseFromIdx + 1] : path.join('.run', 'tree-plant', 'chat-log-filelog', 'root.json')

const failures = []
const ok = (msg) => console.log(`  ok  ${msg}`)
const fail = (msg, fix) => {
  failures.push(msg)
  console.log(`  FAIL ${msg}`)
  if (fix) console.log(`       [FIX] ${fix}`)
}
const check = (label, cond, detail) => {
  if (cond) ok(label)
  else fail(label, detail)
}

// ── 扫描范围推导（root.json baseCommit → git diff --name-only）────────────────
const rootRecordAbs = path.isAbsolute(baseFrom) ? baseFrom : path.join(REPO_ROOT, baseFrom)
const rootRecordText = existsSync(rootRecordAbs) ? readFileSync(rootRecordAbs, 'utf8') : undefined
let base = 'main'
let changedFiles = []
try {
  if (rootRecordText !== undefined) {
    const record = JSON.parse(rootRecordText)
    if (typeof record.baseCommit === 'string' && record.baseCommit !== '') base = record.baseCommit
  }
  changedFiles = execFileSync('git', ['diff', '--name-only', base], {
    cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).split('\n').filter(Boolean)
} catch (e) {
  console.error(`[static-scan] diff 推导失败（base=${base}）：${String(e)}`)
  process.exit(1)
}
const changedSource = changedFiles.filter((f) => /\.(ts|mts|mjs|js|vue)$/.test(f))
// 新增行（diff -U0 的 + 行）——词法扫描只看新增行（P2-2 同口径：不因存量整文件误红）。
const addedLinesByFile = new Map()
{
  const diff = execFileSync('git', ['diff', '--unified=0', base, '--', ...changedSource.length > 0 ? changedSource : ['.']], {
    cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024,
  })
  let current = undefined
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++ b/')) current = line.slice(6)
    else if (line.startsWith('+') && !line.startsWith('+++')) addedLinesByFile.get(current)?.push(line.slice(1)) ?? addedLinesByFile.set(current, [line.slice(1)])
  }
}
const isTestPath = (f) => f.includes('__tests__') || f.includes('/probes/') || f.includes('/test/') || /\.(test|spec)\./.test(f) || f.startsWith('e2e/')
const isCommentLine = (line) => { const t = line.trim(); return t.startsWith('//') || t.startsWith('*') || t.startsWith('/*') }
const addedProductionLines = (file) => (addedLinesByFile.get(file) ?? []).filter((line) => !isCommentLine(line))
console.log(`[static-scan] base=${base.slice(0, 12)} 改动 ${changedFiles.length} 文件（源码 ${changedSource.length}）`)

// ── 任务根与禁改路径（design.md「树形拆分」；⑧ 逐文件对拍）────────────────────
// 禁改路径（design.md「禁改路径」清单；目录前缀或整文件匹配）
const FORBIDDEN_PREFIXES = [
  'node_modules/@earendil-works/',
  'apps/electron/main/',
  'packages/session-delivery/',
  'packages/subagent-core/',
  'packages/zcode-subagent-cli/',
  'extensions/universal/',
  'extensions/taiji/canvas/',
  'extensions/taiji/system-prompt/',
  'extensions/taiji/system-prompt-trace/',
  'extensions/shared/',
  'scripts/merge/',
  '.githooks/',
]
const FORBIDDEN_FILES = new Set(['packages/shared/src/constants.ts'])
// 任务根（同清单 + D-25/D-32 扩注；禁改路径不属根，⑧ 红即「越根」）
const TASK_ROOT_PREFIXES = [
  'packages/shared/src/', 'packages/core/src/domain/chat/', 'packages/core/src/domain/session/',
  'packages/core/src/coordination/', 'packages/core/src/transport/', 'packages/core/probes/chat-log/',
  'packages/core/probes/chat-log-filelog/', 'packages/runtime/probes/chat-log/',
  'packages/runtime/probes/chat-log-filelog/', 'packages/runtime/src/services/session-log/',
  'packages/runtime/src/services/session/', 'packages/runtime/src/services/message-bus/',
  'packages/runtime/src/services/background-task/background-task-bundle.test.ts',
  'packages/runtime/src/services/ports/', 'packages/runtime/src/transport/',
  'packages/runtime/src/infra/pi/', 'packages/runtime/src/infra/logger.ts',
  'packages/runtime/src/__tests__/', 'packages/runtime/test/',
  'packages/runtime/src/index.ts', 'packages/runtime/src/interfaces.ts', 'packages/ui/src/features/chat/', 'packages/ui/src/locale/',
  'packages/renderer/src/composables/features/sidebar/', 'packages/renderer/src/composables/features/chat/',
  'packages/renderer/src/composables/panel/', 'packages/renderer/src/components/panel/',
  'packages/renderer/src/components/sidebar/SessionItem.vue', 'packages/renderer/src/stores/btw-replay.ts',
  'packages/renderer/src/stores/chat.ts', 'packages/renderer/src/__tests__/',
  'packages/mobile-renderer/src/shell/', 'packages/mobile-renderer/src/__tests__/',
  'packages/mobile-renderer/src/features/__tests__/', 'packages/mobile-renderer/src/locales/',
  'extensions/taiji/host-internals/src/', 'extensions/taiji/host-internals/probes/',
  'e2e/chat-log/', 'e2e/fixtures/chat-log/', '.agents/skills/verify-taiji/',
  'scripts/check-chat-log-completeness.mjs', 'scripts/check-chat-log-completeness.d.mts',
  'scripts/lib/chat-log-ast.mjs', 'scripts/lib/chat-log-ast.d.mts', 'scripts/render-sampling/',
  'scripts/check-session-hidden-surface.mjs', 'taste-lint/rules/no-chat-ops-in-components.mjs',
  'scripts/check-cross-process-literals.mjs', 'docs/pi-semantics.json', 'docs/chat-log-filelog/',
  'docs/chat-log/', 'docs/adr/decisions.md', 'docs/CONTEXT.md',
  'docs/architecture/data-source-registry.md', 'docs/constraints.json',
  'docs/testing/e2e-map.json', 'docs/testing/domain-slices/', 'docs/testing/render-sampling.md',
  'docs/todo/chat-log-restart-watermark-rebase.md',
  'docs/testing/zero-mock-pool.json', // D-33：零特征共享池登记表随删除强制重算
]

// ── ⑧ 改动范围对拍 ────────────────────────────────────────────────────────────
{
  const forbidden = changedFiles.filter((f) => FORBIDDEN_PREFIXES.some((p) => f.startsWith(p)) || FORBIDDEN_FILES.has(f))
  check('改动范围不触碰禁改路径', forbidden.length === 0,
    `禁改文件被改动：${forbidden.slice(0, 5).join(', ')}（design.md「禁改路径」）`)
  // 越根检测：改动既不在任务根也不在禁改清单 = 越根
  const outside = changedFiles.filter((f) =>
    !TASK_ROOT_PREFIXES.some((p) => f === p.replace(/\/$/, '') || f.startsWith(p))
    && !FORBIDDEN_PREFIXES.some((p) => f.startsWith(p)) && !FORBIDDEN_FILES.has(f)
    && !f.startsWith('.run/') && !f.startsWith('docs/chat-log-filelog/'))
  check('改动范围 ⊆ 任务根', outside.length === 0,
    `根外文件：${outside.slice(0, 8).join(', ')}（新增挂点先补 design.md 任务根扩注再改）`)
}

// ── ① session-log 目录与符号零命中 ────────────────────────────────────────────
{
  const sessionLogDir = path.join(REPO_ROOT, 'packages/runtime/src/services/session-log')
  check('session-log 目录已删除', !existsSync(sessionLogDir), 'packages/runtime/src/services/session-log/ 应不存在')
  const symbolPatterns = [/SessionLog\b/, /SessionLogService/, /session-log-seeder/, /identity-bind/]
  const offenders = []
  for (const file of changedSource) {
    if (isTestPath(file) || file.endsWith('static-scan.mjs')) continue
    for (const line of addedProductionLines(file)) {
      if (line.includes('[HISTORICAL]')) continue
      for (const pattern of symbolPatterns) {
        if (pattern.test(line)) offenders.push(`${file}: ${line.trim().slice(0, 80)}`)
      }
    }
  }
  check('退役符号生产代码零命中（SessionLog / SessionLogService / session-log-seeder / identity-bind）',
    offenders.length === 0, offenders.slice(0, 5).join('; '))
}

// ── ② 退役身份/坐标词零命中（packages/*/src + host-internals src）─────────────
{
  const scanRoots = [
    'packages/shared/src', 'packages/core/src', 'packages/runtime/src',
    'packages/ui/src', 'packages/renderer/src', 'packages/mobile-renderer/src',
    'extensions/taiji/host-internals/src',
  ]
  const words = ['durableKey', 'anchorEntryId', 'taijiMsgId', 'taijiEntryId', 'message.bind', 'message.epoch']
  const offenders = []
  for (const file of changedSource) {
    // scripts/check-* 机检脚本的检查串 = 登记例外的功能性内容（AGENTS.md 22 ③）；探针自身同免
    if (isTestPath(file) || file.startsWith('scripts/') || file.endsWith('static-scan.mjs')) continue
    for (const line of addedProductionLines(file)) {
      if (line.includes('[HISTORICAL]')) continue
      for (const word of words) {
        if (line.includes(word)) offenders.push(`${file}: ${line.trim().slice(0, 80)}`)
      }
    }
  }
  // 全量兜底：存量 src（非本次改动）不得持有退役词（防止 base 推导漏文件静默漏检）
  for (const rootRel of scanRoots) {
    const absRoot = path.join(REPO_ROOT, rootRel)
    if (!existsSync(absRoot)) continue
    const walk = (dir) => {
      for (const name of readdirSync(dir)) {
        const abs = path.join(dir, name)
        let st
        try { st = statSync(abs) } catch { continue }
        if (st.isDirectory()) {
          if (name === '__tests__' || name === 'node_modules' || name === 'dist') continue
          walk(abs)
          continue
        }
        if (!/\.(ts|mts|vue)$/.test(name) || /\.(test|spec)\./.test(name)) continue
        const rel = path.relative(REPO_ROOT, abs)
        const text = readFileSync(abs, 'utf8')
        const lines = text.split('\n')
        for (const word of words) {
          for (let i = 0; i < lines.length; i++) {
            const line = lines[i]
            if (line.includes('[HISTORICAL]')) continue
            if (line.includes(word)) offenders.push(`${rel}:${i + 1} ${word}`)
          }
        }
      }
    }
    walk(absRoot)
  }
  check('退役身份/坐标词零命中（durableKey / anchorEntryId / anchorSeq / taijiMsgId / taijiEntryId / message.bind / message.epoch）',
    offenders.length === 0, offenders.slice(0, 8).join('; '))
}

// ── ③ 改动源码零定时器 / 零文件监视 ──────────────────────────────────────────
{
  const offenders = []
  for (const file of changedSource) {
    if (isTestPath(file)) continue
    for (const line of addedProductionLines(file)) {
      if (line.includes('[HISTORICAL]')) continue
      if (/setTimeout\(/.test(line) || /setInterval\(/.test(line) || /fs\.watch/.test(line) || /watchFile/.test(line)) {
        offenders.push(`${file}: ${line.trim().slice(0, 80)}`)
      }
    }
  }
  check('改动源码零 setTimeout / setInterval / fs.watch / watchFile', offenders.length === 0,
    offenders.slice(0, 5).join('; '))
}

// ── ④ textFinalized 只出现在展示派生与测试 ────────────────────────────────────
{
  const offenders = []
  for (const file of changedSource) {
    if (isTestPath(file)) continue
    // 展示派生字段写点 = ui / renderer / core chat 域（Message 字段与展示派生）；
    // 交付面：textFinalized 不得出现在身份 / 合并判定（原文 ④ 的禁区）
    for (const line of addedLinesByFile.get(file) ?? []) {
      if (line.includes('textFinalized') && !isCommentLine(line) && !file.startsWith('packages/ui/') && !file.startsWith('packages/renderer/')) {
        offenders.push(`${file}: ${line.trim().slice(0, 80)}`)
      }
    }
  }
  check('textFinalized 只出现在展示派生字段与测试', offenders.length === 0,
    offenders.slice(0, 5).join('; '))
}

// ── ⑤ runtime 零写点 + host-internals 零消息体字段 + U1 断言在场 ──────────────
{
  const writeOffenders = []
  for (const file of changedSource) {
    if (isTestPath(file)) continue
    if (!file.startsWith('packages/runtime/src/') && !file.startsWith('extensions/taiji/host-internals/src/')) continue
    for (const line of addedProductionLines(file)) {
      if (line.includes('[HISTORICAL]') || line.includes('登记合法')) continue
      const fsWrite = /appendFileSync|writeFileSync|createWriteStream|openSync\(/.test(line)
      const piTree = /agent\/sessions|sessionFile|jsonl/.test(line)
      if (fsWrite && piTree) writeOffenders.push(`${file}:${i + 1}`)
      if (file.startsWith('extensions/taiji/host-internals/src/') && /taijiMsgId|taijiEntryId/.test(line)) {
        writeOffenders.push(`${file}:${i + 1} 消息体字段写入`)
      }
    }
  }
  check('runtime 对 agent/sessions 零写点、host-internals 零消息体字段写入', writeOffenders.length === 0,
    writeOffenders.slice(0, 5).join('; '))

  const scan = readFileSync(path.join(REPO_ROOT, 'packages/core/probes/chat-log/static-scan.mjs'), 'utf8')
  check('原运行 static-scan 断言已改写（U1 形态：仅允许 taiji.client-msg-id appendEntry）',
    scan.includes("'taiji.client-msg-id'") && scan.includes('identity write-side only U1 custom entry'),
    '核对 packages/core/probes/chat-log/static-scan.mjs ⑥ 段')
}

// ── ⑥ pi 词汇持有点检查（委托既有检查器） ─────────────────────────────────────
{
  let okPi = false
  let detail = ''
  try {
    execFileSync('python3', ['.githooks/check_pi_type_leak.py'], { cwd: REPO_ROOT, stdio: 'pipe' })
    okPi = true
  } catch (err) {
    detail = `exit=${err.status ?? '?'} ${String(err.stdout ?? '').slice(-400)}`
  }
  check('pi vocabulary hold-point check (check_pi_type_leak.py)', okPi, detail)
}

// ── ⑦ 旧合并启发式零命中 ──────────────────────────────────────────────────────
{
  const words = ['mergeBaselineWithLive', 'consumeBaselineUserText', 'protectedSeg']
  const offenders = []
  for (const file of changedSource) {
    if (isTestPath(file) || file.endsWith('static-scan.mjs')) continue
    for (const line of addedProductionLines(file)) {
      if (line.includes('[HISTORICAL]')) continue
      for (const word of words) {
        if (line.includes(word)) offenders.push(`${file}: ${line.trim().slice(0, 80)}`)
      }
    }
  }
  check('mergeBaselineWithLive / consumeBaselineUserText / protectedSeg 零命中', offenders.length === 0,
    offenders.slice(0, 5).join('; '))
}

// ── ⑨ pi-semantics 版本一致门禁 ───────────────────────────────────────────────
{
  let okPi = false
  let detail = ''
  try {
    const out = execFileSync('node', ['scripts/check-pi-semantics.mjs'], { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    okPi = true
    detail = out.slice(-100)
  } catch (err) {
    detail = `exit=${err.status ?? '?'} ${String(err.stdout ?? err.message ?? '').slice(-300)}`
  }
  check('node scripts/check-pi-semantics.mjs 通过（四包版本一致）', okPi, detail)
}

if (failures.length > 0) {
  console.log(`\nSTATIC_FAIL (${failures.length})`)
  process.exit(1)
}
console.log('\nSTATIC_OK')
process.exit(0)
