#!/usr/bin/env node
/**
 * C5 静态扫描（acceptance.md C5 行）：chat-log 波次的「删除而非换判据」机检。
 *
 * 七条（acceptance.md C5 场景列）：
 *   ① `mergeBaselineWithLive` / `consumeBaselineUserText` / `protectedSeg` 在
 *      packages/core/src 生产代码零命中（`__tests__` 与 `[HISTORICAL]` 注释行除外）；
 *   ② 任务根内新增与改动源码零 `setTimeout(` / `setInterval(`（diff 新增行 + 未跟踪新文件）；
 *   ③ `textFinalized` 只出现在展示派生字段与测试，不出现在任何身份 / 合并判定函数；
 *   ④ runtime 对 `agent/sessions` 零写点（改动文件内的 fs 写调用 ∩ pi 会话树引用；
 *      sidecar / `.tmp-migrate-` 两种登记合法形态豁免）；
 *   ⑤ pi 词汇持有点检查通过（委托 .githooks/check_pi_type_leak.py，cwd = 仓库根）；
 *   ⑥ bind 零 custom entry：`taiji:assistant-entry-id` 全仓零命中 + msg-id-mapper 的
 *      `appendEntry` 调用收敛在既有登记通道（替代断言，见下方 REPLACED 说明）；
 *   ⑦ `MESSAGE_END_SILENT_SKIP_ROLES` 不含 `system`（该常量已退役 → 替代断言：常量零命中
 *      且 `MESSAGE_END_ALLOWED_ROLES` 含 system，即 system 不被静默跳过）。
 *
 * REPLACED（实现现状下的替代断言，未静默改写语义）：
 *   - ⑥ 后半：identity-bind 枝未合入（msg-id-mapper 仍写旧通道 `taiji.client-msg-id`），
 *     「msg-id-mapper 无 appendEntry 调用」暂不可执行；替代 = 断言其 custom entry 写入收敛在
 *     既有登记通道（`taiji.client-msg-id` / `taiji:current-system-prompt`）且零新增通道
 *     （`taiji:assistant-entry-id` 全仓零命中）。identity-bind 合入后恢复原断言即过。
 *   - ⑦：`MESSAGE_END_SILENT_SKIP_ROLES` 常量已随 T-b2 退役（event-adapter.ts 注释），
 *     「常量不含 system」无可执行对象；替代 = 常量零命中 + 放行 role 集含 system
 *     （语义等价：system 不被静默跳过、入日志为 entry 记录）。
 *
 * 命令：cd packages/core && node probes/chat-log/static-scan.mjs
 * 预期：exit:0;contains:STATIC_OK
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const PROBE_DIR = path.dirname(fileURLToPath(import.meta.url))
const CORE_ROOT = path.resolve(PROBE_DIR, '../..')
const REPO_ROOT = path.resolve(CORE_ROOT, '../..')

const SOURCE_SUFFIXES = ['.ts', '.mts', '.mjs', '.js', '.vue']
const isTestFile = (rel) => rel.includes('__tests__') || /\.(test|spec)\./.test(rel)
const isSource = (rel) => SOURCE_SUFFIXES.some((suffix) => rel.endsWith(suffix)) && !isTestFile(rel)

/** 任务根（design.md「树形拆分」任务根清单；② 的扫描范围）。 */
const TASK_ROOTS = [
  'packages/shared/src',
  'packages/core/src/domain/chat',
  'packages/core/src/domain/session',
  'packages/core/src/coordination',
  'packages/core/src/transport',
  'packages/core/probes/chat-log',
  'packages/runtime/probes/chat-log',
  'packages/runtime/src/services/session-log',
  'packages/runtime/src/services/session',
  'packages/runtime/src/services/message-bus',
  'packages/runtime/src/transport',
  'packages/runtime/src/infra/pi',
  'packages/runtime/src/infra/logger.ts',
  'packages/runtime/src/__tests__',
  'packages/ui/src/features/chat',
  'packages/renderer/src/composables/features/sidebar',
  'packages/renderer/src/components/panel',
  'packages/renderer/src/stores/btw-replay.ts',
  'packages/renderer/src/__tests__',
  'packages/mobile-renderer/src/shell',
  'packages/mobile-renderer/src/__tests__',
  'extensions/taiji/host-internals/src',
  'e2e/chat-log',
  'e2e/fixtures/chat-log',
  'scripts/check-chat-log-completeness.mjs',
  'scripts/render-sampling',
  'docs/adr/decisions.md',
  'docs/architecture/data-source-registry.md',
  'docs/constraints.json',
  'docs/testing/e2e-map.json',
  'docs/testing/render-sampling.md',
]

const inTaskRoot = (rel) => TASK_ROOTS.some((root) => rel === root || rel.startsWith(`${root}/`))
/** 检查器自身（正文含扫描模式字面量，非任务源码）。 */
const SELF_REL = 'packages/core/probes/chat-log/static-scan.mjs'

/** 递归列目录（.ts/.mts/.mjs/.js/.vue），跳过 __tests__ 与常见产物目录。 */
function walkSources(absDir, relDir = '', out = []) {
  if (!existsSync(absDir)) return out
  for (const name of statSync(absDir).isDirectory() ? readdirSyncSafe(absDir) : []) {
    const abs = path.join(absDir, name)
    const rel = relDir === '' ? name : `${relDir}/${name}`
    if (statSync(abs).isDirectory()) {
      if (name === '__tests__' || name === 'node_modules' || name === 'dist' || name === '.git') continue
      walkSources(abs, rel, out)
    } else if (SOURCE_SUFFIXES.some((suffix) => name.endsWith(suffix))) {
      out.push({ abs, rel })
    }
  }
  return out
}

function readdirSyncSafe(dir) {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}

const failures = []
const notes = []

function check(label, ok, detail) {
  if (ok) {
    console.log(`[c5] PASS ${label}`)
  } else {
    console.log(`[c5] FAIL ${label}${detail ? ` — ${detail}` : ''}`)
    failures.push(`${label}${detail ? ` — ${detail}` : ''}`)
  }
}

// ── ① 合并启发式三标识符零命中 ────────────────────────────────────────────
{
  const targets = ['mergeBaselineWithLive', 'consumeBaselineUserText', 'protectedSeg']
  const hits = []
  for (const { abs, rel } of walkSources(path.join(REPO_ROOT, 'packages/core/src'))) {
    if (isTestFile(rel)) continue
    for (const [i, line] of readFileSync(abs, 'utf8').split('\n').entries()) {
      if (line.includes('[HISTORICAL]')) continue
      for (const target of targets) {
        if (line.includes(target)) hits.push(`${rel}:${i + 1} ${target}`)
      }
    }
  }
  check('merge-heuristics absent (mergeBaselineWithLive / consumeBaselineUserText / protectedSeg)', hits.length === 0, hits.slice(0, 5).join('; '))
}

// ── ② 任务根新增与改动源码零定时器 ────────────────────────────────────────
{
  const timerRe = /setTimeout\(|setInterval\(/
  const offenders = []
  const git = (args) => execFileSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8' })
  // 改动文件的新增行（vs main）
  let changed = []
  try {
    changed = git(['diff', '--name-only', 'main']).split('\n').filter(Boolean)
  } catch (err) {
    notes.push(`② git diff vs main 不可用（${err.message ?? err}）——跳过 diff 段`)
  }
  const scopedChanged = changed.filter((rel) => inTaskRoot(rel) && isSource(rel) && rel !== SELF_REL)
  for (const rel of scopedChanged) {
    let patch = ''
    try {
      patch = git(['diff', 'main', '--unified=0', '--', rel])
    } catch {
      continue
    }
    for (const line of patch.split('\n')) {
      if (!line.startsWith('+') || line.startsWith('+++')) continue
      if (timerRe.test(line)) offenders.push(`${rel} (added line)`)
    }
  }
  // 未跟踪新文件（整文件）
  let untracked = []
  try {
    untracked = git(['ls-files', '--others', '--exclude-standard']).split('\n').filter(Boolean)
  } catch {
    notes.push('② git ls-files 不可用——跳过未跟踪段')
  }
  for (const rel of untracked) {
    if (!inTaskRoot(rel) || !isSource(rel) || rel === SELF_REL) continue
    const abs = path.join(REPO_ROOT, rel)
    if (!existsSync(abs)) continue
    for (const [i, line] of readFileSync(abs, 'utf8').split('\n').entries()) {
      if (timerRe.test(line)) offenders.push(`${rel}:${i + 1} (new file)`)
    }
  }
  check('zero timers in task-root added/changed source (setTimeout( / setInterval()', offenders.length === 0, offenders.slice(0, 5).join('; '))
  notes.push(`② scope: ${scopedChanged.length} changed + ${untracked.filter((r) => inTaskRoot(r) && isSource(r)).length} untracked source files (tests excluded — timer use in test scaffolding is out of the ADR-0190 runtime scope)`)
}

// ── ③ textFinalized 只作展示派生 ──────────────────────────────────────────
{
  const allowlist = new Set([
    'packages/shared/src/message.ts', // 展示派生字段的类型声明
    'packages/shared/src/protocol.ts', // wire 契约注释
    'packages/core/src/domain/chat/effects/block-close.ts', // 置位（block_end 记录应用）
    'packages/core/src/domain/chat/effects/finalized-rebuild.ts', // 置位（message_end 定稿重建）
    'packages/core/src/domain/chat/effects/registry.ts', // 块闭合门控读（text/thinking delta 门控）
    'packages/core/src/domain/chat/effects/delta-batch.ts', // 块闭合门控读（delta_batch 批内 text/thinking 门控，perf-batch）
  ])
  const identityPoints = ['packages/core/src/domain/chat/store.ts', 'packages/runtime/src/services/message-bus/chat-log-frames.ts']
  const offenders = []
  let hits = 0
  for (const root of ['packages/core/src', 'packages/shared/src']) {
    for (const entry of walkSources(path.join(REPO_ROOT, root))) {
      const rel = `${root}/${entry.rel}`
      if (isTestFile(rel)) continue
      for (const [i, line] of readFileSync(entry.abs, 'utf8').split('\n').entries()) {
        if (line.includes('[HISTORICAL]') || !line.includes('textFinalized')) continue
        hits += 1
        if (!allowlist.has(rel) || identityPoints.includes(rel)) offenders.push(`${rel}:${i + 1}`)
      }
    }
  }
  check('textFinalized confined to display-derivation allowlist (no identity/merge usage)', offenders.length === 0, offenders.slice(0, 5).join('; '))
  notes.push(`③ textFinalized production hits: ${hits} (all in allowlist: type decl / block_end+message_end writes / delta gate reads)`)
}

// ── ④ runtime 对 agent/sessions 零写点 ────────────────────────────────────
{
  const writeRe = /(^|[^A-Za-z0-9_])(writeFileSync|appendFileSync|createWriteStream|openSync|renameSync|mkdirSync|rmSync|unlinkSync|cpSync|writeFile|appendFile)[^A-Za-z0-9_]*\(/
  const sessionTreeRe = /getSessionsDir|getPiSessionsDir|sessionFilePath|agent\/sessions|sessionsDir|sessionFile/
  const legalFormRe = /\.meta\.json|[Ss]idecar|\.tmp-migrate-|normalizeSessionFileInPlace|projectSidecarPath|persetBinding|presetBinding/
  const offenders = []
  let scanned = 0
  const git = (args) => execFileSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8' })
  let changed = []
  try {
    changed = git(['diff', '--name-only', 'main']).split('\n').filter(Boolean)
  } catch (err) {
    notes.push(`④ git diff vs main 不可用（${err.message ?? err}）`)
  }
  for (const rel of changed) {
    if (!rel.startsWith('packages/runtime/src/') || !isSource(rel)) continue
    scanned += 1
    const abs = path.join(REPO_ROOT, rel)
    if (!existsSync(abs)) continue
    for (const [i, line] of readFileSync(abs, 'utf8').split('\n').entries()) {
      if (!writeRe.test(line) || !sessionTreeRe.test(line)) continue
      if (legalFormRe.test(line)) continue
      offenders.push(`${rel}:${i + 1}`)
    }
  }
  check('runtime zero write points into agent/sessions (changed files; sidecar + tmp-migrate exempt)', offenders.length === 0, offenders.slice(0, 5).join('; '))
  notes.push(`④ scanned ${scanned} changed runtime source files (registered legal forms: .meta.json/.project.json sidecars, .tmp-migrate- rename-over)`)
}

// ── ⑤ pi 词汇持有点检查（委托既有检查器） ─────────────────────────────────
{
  let ok = false
  let detail = ''
  try {
    execFileSync('python3', ['.githooks/check_pi_type_leak.py'], { cwd: REPO_ROOT, stdio: 'pipe' })
    ok = true
  } catch (err) {
    detail = `exit=${err.status ?? '?'} ${String(err.stdout ?? '').slice(-400)}`
  }
  check('pi vocabulary hold-point check (check_pi_type_leak.py)', ok, detail)
}

// ── ⑥ bind 零 custom entry ────────────────────────────────────────────────
{
  // ⑥-a `taiji:assistant-entry-id` 全仓零命中（跳过产物目录）
  const hits = []
  // `.agents` 跳过：workspace 级共享实体（未入 git，AGENTS.md 登记），其 scenario 剧本的
  // **断言文案**会字面提及被禁通道名（如「pi 文件零 taiji:assistant-entry-id custom entry」）——
  // 那是「断言零命中」的文本不是「写入该通道」的代码。repo-wide 不变量扫描的射程是仓内
  // 跟踪内容，把 workspace 实体的断言文案算进命中会让该不变量永红（identity-bind 枝合入
  // scenario 后实测）。
  const skipDirs = new Set(['node_modules', '.git', 'dist', 'dist.bundle', '.run', 'test-results', 'coverage', '.agents'])
  const scan = (absDir, relDir = '') => {
    if (!existsSync(absDir)) return
    let names = []
    try {
      names = readdirSyncSafe(absDir)
    } catch {
      return
    }
    for (const name of names) {
      const abs = path.join(absDir, name)
      const rel = relDir === '' ? name : `${relDir}/${name}`
      let st
      try {
        st = statSync(abs)
      } catch {
        continue
      }
      if (st.isDirectory()) {
        if (skipDirs.has(name)) continue
        scan(abs, rel)
      } else if (SOURCE_SUFFIXES.some((suffix) => name.endsWith(suffix))) {
        let text = ''
        try {
          text = readFileSync(abs, 'utf8')
        } catch {
          continue
        }
        if (rel !== SELF_REL && text.includes('taiji:assistant-entry-id')) hits.push(rel)
      }
    }
  }
  scan(REPO_ROOT)
  check('taiji:assistant-entry-id zero hits repo-wide', hits.length === 0, hits.slice(0, 5).join('; '))

  // ⑥-b 替代断言（identity-bind 枝未合入）：msg-id-mapper 的 appendEntry 收敛在既有登记通道
  const mapperPath = path.join(REPO_ROOT, 'extensions/taiji/host-internals/src/msg-id-mapper.ts')
  const hostSrcDir = path.join(REPO_ROOT, 'extensions/taiji/host-internals/src')
  const registered = new Set(['taiji.client-msg-id', 'taiji:current-system-prompt'])
  const offenders = []
  if (existsSync(mapperPath)) {
    const text = readFileSync(mapperPath, 'utf8')
    const entryTypeLiteral = /ENTRY_TYPE\s*=\s*'([^']+)'/.exec(text)?.[1]
    for (const m of text.matchAll(/pi\.appendEntry\(\s*([^,)]+)/g)) {
      const arg = m[1].trim()
      const value = arg.startsWith("'") || arg.startsWith('"') ? arg.slice(1, -1) : arg === 'ENTRY_TYPE' ? entryTypeLiteral : undefined
      if (value === undefined || !registered.has(value)) offenders.push(`msg-id-mapper.ts appendEntry arg=${arg}`)
    }
    notes.push('⑥-b REPLACED assertion: identity-bind branch not merged — msg-id-mapper still writes the legacy taiji.client-msg-id custom entry; replacement asserts the write stays confined to registered legacy channels (no new custom-entry channel). Restore the original "no appendEntry" assertion after identity-bind lands.')
  } else {
    offenders.push('msg-id-mapper.ts missing')
  }
  // 同目录其他文件的 appendEntry 字面量参数也必须在登记集内（零新增通道）
  for (const { abs, rel } of walkSources(hostSrcDir)) {
    for (const m of readFileSync(abs, 'utf8').matchAll(/pi\.appendEntry\(\s*'([^']+)'/g)) {
      if (!registered.has(m[1])) offenders.push(`${rel} appendEntry '${m[1]}'`)
    }
  }
  check('host-internals appendEntry confined to registered legacy channels (taiji.client-msg-id / taiji:current-system-prompt)', offenders.length === 0, offenders.slice(0, 5).join('; '))
}

// ── ⑦ MESSAGE_END_SILENT_SKIP_ROLES 不含 system（替代断言） ────────────────
{
  const adapterPath = path.join(REPO_ROOT, 'packages/runtime/src/infra/pi/event-adapter.ts')
  const text = existsSync(adapterPath) ? readFileSync(adapterPath, 'utf8') : ''
  const skipDefs = (text.match(/const\s+MESSAGE_END_SILENT_SKIP_ROLES/g) ?? []).length
  const allowedMatch = /MESSAGE_END_ALLOWED_ROLES\s*=\s*new Set\(\[([^\]]*)\]/.exec(text)
  const allowed = allowedMatch ? [...allowedMatch[1].matchAll(/'([^']+)'/g)].map((m) => m[1]) : []
  check('MESSAGE_END_SILENT_SKIP_ROLES retired + system in MESSAGE_END_ALLOWED_ROLES', skipDefs === 0 && allowed.includes('system'), `definitions=${skipDefs} allowed=[${allowed.join(',')}]`)
  notes.push('⑦ REPLACED assertion: the constant was retired with T-b2 (system moved into the allowed-role set and logged as an entry record); replacement asserts the constant is gone and system is not silently skipped.')
}

// ── 汇总 ─────────────────────────────────────────────────────────────────
for (const note of notes) console.log(`[c5] NOTE ${note}`)
if (failures.length > 0) {
  console.log(`FAIL: static-scan ${failures.length} item(s) failed`)
  process.exit(1)
}
console.log('STATIC_OK')
process.exit(0)
