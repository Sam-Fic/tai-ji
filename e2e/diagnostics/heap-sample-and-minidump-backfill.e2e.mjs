#!/usr/bin/env node
/**
 * e2e/diagnostics/heap-sample-and-minidump-backfill.e2e.mjs —— 验收 T17（观测补强与
 * 水位取证 F11）真机探针。
 *
 * 两段断言：
 *  ① heap-sample 观测行补强：以 session.switch RPC 制造事件边界（renderer heap-observer
 *     只挂事件边界采样，packages/renderer/src/boot/heap-observer.ts），等新 heap-sample
 *     日志行落 <dataDir>/logs/main-<date>.log，断言行 meta 同时含 workingSetSizeKB
 *     （main 侧 app.getAppMetrics 按 renderer OS pid 匹配，heap-sample-ipc.ts）与
 *     6 细分计数字段（mainPartitionCount / virtualPartitionCount / foldStateCount /
 *     entryStateCount / lruTrackedCount / totalMessages，core getDiagnosticsCounts W2-G1）。
 *  ② minidump 启动回填：构造带 Crashpad 注解的合成 .dmp 写入 tmp 隔离的 pendingDir
 *     （mkdtemp 下，不碰实例数据目录），随后驱动启动回填入口。
 *
 *     回填驱动口径（重启 vs 直驱）：生产回填点在 main 启动单次扫描（main.ts ④，
 *     实例生命周期由调用方管理，探针不重启实例），降级为「node 直驱 backfillMinidumpSummaries
 *     对 tmp pendingDir+journal 跑一遍」——子进程 `node --import tsx` import 真实模块
 *     apps/electron/main/diagnostics/minidump-backfill.ts（依赖仅 node:fs/path，
 *     @taiji/shared 为 type-only import 不落运行时），journal writer 以生产
 *     CrashJournalFileWriter.append 的行形态逐字段对齐（单行 JSON.stringify + ts 缺省补
 *     ISO 时刻，apps/electron/main/logs/crash-journal.ts）。断言 tmp journal 新增行
 *     event=crash、reason=oom、minidumpSummary.v8OomLocation / pid / ptype / layer 与
 *     合成真值逐字往返。回填幂等（已回填文件名从 journal 读集合跳过），本探针 dump 名
 *     唯一带 probe-t17-synthetic 标记；tmp 目录在 finally 整树清理（P-08-4：合成 crash
 *     行不落实例真 journal——pid=探针进程的合成行与真实崩溃行无差别，永久留存 = 取证
 *     面污染）。
 *
 * 前置（验收流程保证，探针不起实例、不杀进程）：dev 实例运行中；本探针不需要 faux
 * （不灌消息，切换空会话即产生 session-switch 采样边界；实例无会话时自建一个）。
 * tsx 依赖：仓内 dev 工具链（node_modules/.bin/tsx，hoisted 到仓根），探针本体零 npm import。
 *
 * 用法（acceptance.md T17 行）：
 *   node e2e/diagnostics/heap-sample-and-minidump-backfill.e2e.mjs --repo .
 *   [--data-dir <dir>] [--cdp-port <port>] [--instance-name <n>] [--timeout 60000] [--help]
 *
 * 输出：FORENSICS_OK（逐字）于两段全过；exit 0 / 1（断言失败）/ 2（用法错误）/
 *       3（拒绝弃测：实例不在 / 采样行不出 / tsx 不可用——不杀任何进程）。
 *       数据目录与 CDP 端口经 harness resolveProbeInstance 单源解析：缺省
 *       （dev-instance.mjs --print），--data-dir / --cdp-port 成对覆盖（只传其一拒测），
 *       --instance-name 走 verify-taiji 隔离实例派生（P-08-2）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { connectRuntime, connectRendererCdp, parseFlags, resolveProbeInstance, sleep } from '../../scripts/perf-probes/lib/harness.mjs'
import { buildAlignedMinidump, buildTextMinidump } from './synthetic-minidump.mjs'

const USAGE = `usage: node e2e/diagnostics/heap-sample-and-minidump-backfill.e2e.mjs --repo .
  [--data-dir <dir>]     实例数据目录（缺省 = dev-instance.mjs --print 派生；须与 --cdp-port 成对）
  [--cdp-port <port>]    renderer CDP 端口（缺省 = --print 派生；须与 --data-dir 成对）
  [--instance-name <n>]  verify-taiji 隔离实例名（--name 值；优先于 --data-dir/--cdp-port）
  [--timeout <ms>]       采样行等待 / 子进程预算（默认 60000，到期弃测 exit 3）
  [--help]`

const flags = parseFlags()
if (flags.help) { console.log(USAGE); process.exit(0) }

const repoArg = typeof flags.repo === 'string' ? flags.repo : '.'
const repoRoot = path.resolve(process.cwd(), repoArg)
const timeoutMs = Number(flags.timeout ?? 60000)
if (!Number.isFinite(timeoutMs) || timeoutMs < 1000) {
  console.error('[t17] --timeout 须为 >=1000 的毫秒数'); process.exit(2)
}

/** F11 观测行字段契约：main 侧补强 1 字段 + renderer 6 细分计数字段。 */
const REQUIRED_SAMPLE_FIELDS = [
  'workingSetSizeKB',
  'mainPartitionCount',
  'virtualPartitionCount',
  'foldStateCount',
  'entryStateCount',
  'lruTrackedCount',
  'totalMessages',
]

/** 实例定位：harness resolveProbeInstance 单源（默认 --print 派生 / 隔离实例 / 成对覆盖，端口禁硬编码）。 */
function resolveInstance () {
  return resolveProbeInstance(repoRoot, {
    instanceName: typeof flags['instance-name'] === 'string' ? flags['instance-name'] : undefined,
    dataDir: typeof flags['data-dir'] === 'string' ? flags['data-dir'] : undefined,
    cdpPort: typeof flags['cdp-port'] === 'string' ? flags['cdp-port'] : undefined,
  })
}

// ── heap-sample 日志增量读取（与 T9 同构：offset 断点续读，只认新行）──────────
function makeHeapSampleWatcher (dataDir) {
  const logsDir = path.join(dataDir, 'logs')
  const offsets = new Map()
  function scan () {
    const found = []
    let files = []
    try {
      files = fs.readdirSync(logsDir).filter((f) => /^main-.*\.log(\.\d+)?$/.test(f)).sort()
    } catch { return found }
    for (const f of files) {
      const full = path.join(logsDir, f)
      let size = 0
      try { size = fs.statSync(full).size } catch { continue }
      const from = offsets.get(f) ?? 0
      if (size <= from) continue
      let text = ''
      let fh = -1
      try {
        fh = fs.openSync(full, 'r')
        const buf = Buffer.alloc(size - from)
        fs.readSync(fh, buf, 0, buf.length, from)
        text = buf.toString('utf8')
      } catch { continue } finally { if (fh >= 0) fs.closeSync(fh) }
      offsets.set(f, size)
      for (const line of text.split('\n')) {
        if (!line.includes('[heap-sample]')) continue
        const at = line.indexOf('{')
        if (at < 0) continue
        try {
          found.push({ ts: Date.parse(line.slice(1, 25)), meta: JSON.parse(line.slice(at)) })
        } catch { /* 断行跳过 */ }
      }
    }
    return found
  }
  async function waitFor (predicate, budgetMs, markMs, reason) {
    const deadline = Date.now() + budgetMs
    for (;;) {
      const hits = scan().filter((s) => Number.isFinite(s.ts) && s.ts >= markMs - 1000 && predicate(s))
      if (hits.length > 0) return hits[hits.length - 1]
      if (Date.now() > deadline) {
        console.error(`[t17] heap-sample 采样行未在预算 ${budgetMs}ms 内出现（等待条件：${reason}）`)
        return null
      }
      await sleep(400)
    }
  }
  return { waitFor }
}

// ── ② 假 dump 构造与回填驱动 ────────────────────────────────────────────────
/**
 * 回填环境类失败（子进程 / tsx 不可用等）——拒绝弃测 exit 3；断言失败走普通 Error exit 1。
 * 用异常而非直呼 process.exit，让外层 finally 能先清 tmp 隔离目录（P-08-4 收尾纪律）。
 */
class RefusalError extends Error {}

/** 回填子进程脚本：import 真实 minidump-backfill.ts（TS 由 --import tsx 编译），
 *  journal writer 与生产 CrashJournalFileWriter.append 行形态逐字段对齐。 */
const BACKFILL_CHILD_SOURCE = `import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
const mod = await import(process.env.T17_MODULE_URL)
const journalPath = process.env.T17_JOURNAL_PATH
mkdirSync(dirname(journalPath), { recursive: true })
const journal = { append (e) {
  const normalized = e.ts ? e : { ...e, ts: new Date().toISOString() }
  appendFileSync(journalPath, JSON.stringify(normalized) + '\\n')
} }
const appended = mod.backfillMinidumpSummaries({
  pendingDir: process.env.T17_PENDING_DIR,
  journalPath,
  journal,
})
console.log('T17_BACKFILL_APPENDED=' + appended.appended)
`

function runBackfillChild (repoRoot, pendingDir, journalPath) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 't17-backfill-'))
  const childPath = path.join(tmpDir, 'run.mjs')
  fs.writeFileSync(childPath, BACKFILL_CHILD_SOURCE)
  const moduleUrl = pathToFileURL(path.join(repoRoot, 'apps', 'electron', 'main', 'diagnostics', 'minidump-backfill.ts')).href
  const r = spawnSync(process.execPath, ['--import', 'tsx', childPath], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: timeoutMs,
    env: { ...process.env, T17_MODULE_URL: moduleUrl, T17_PENDING_DIR: pendingDir, T17_JOURNAL_PATH: journalPath },
  })
  const cleanup = () => { try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch { /* tmp 残留无害 */ } }
  if (r.error || r.status !== 0) {
    cleanup()
    throw new RefusalError(`[t17] 回填子进程失败（node --import tsx，tsx 是仓内 dev 工具链）：`
      + `${r.error?.message ?? `exit=${r.status}`} stderr=${String(r.stderr ?? '').slice(0, 400)}`)
  }
  const mark = /T17_BACKFILL_APPENDED=(\d+)/.exec(String(r.stdout))
  if (!mark) {
    cleanup()
    throw new RefusalError(`[t17] 回填子进程未输出计数标记（stdout=${String(r.stdout).slice(0, 200)}）`)
  }
  cleanup()
  return Number(mark[1])
}

function journalLines (journalPath) {
  try { return fs.readFileSync(journalPath, 'utf8').split('\n').filter((l) => l.trim().length > 0) } catch { return [] }
}

// ── 主流程 ──────────────────────────────────────────────────────────────────
let inst
try {
  inst = resolveInstance()
} catch (err) {
  console.error(`[t17] 实例派生失败：${err.message}——拒绝弃测`); process.exit(3)
}
if (!fs.existsSync(path.join(inst.dataDir, 'runtime.port'))) {
  console.error(`[t17] 实例数据目录无 runtime.port：${inst.dataDir}——dev 实例未运行，拒绝弃测`)
  process.exit(3)
}
const rt = await connectRuntime(inst.dataDir).catch((err) => {
  console.error(`[t17] runtime WS 连接失败：${err.message}——拒绝弃测`); process.exit(3)
})
// CDP 连接 = renderer 在场的连接级校验（不参与驱动；切换边界经 runtime 广播生效）
const cdp = await connectRendererCdp(inst.cdpPort).catch((err) => {
  console.error(`[t17] renderer CDP 连接失败：${err.message}——拒绝弃测`); process.exit(3)
})
console.log(`[t17] connected：dataDir=${inst.dataDir}`)
const watch = makeHeapSampleWatcher(inst.dataDir)

// ① heap-sample 观测行：切换事件边界（实例无会话则自建一个，不需要 faux）。
// 边界采样挂在 renderer（session-switch 边界 = GUI 真实切换），session.switch RPC 只广播
// 激活信号不驱动 renderer——补一次侧栏真实点击（T9 同款已知坑）。
const list = await rt.call('session.list', {}, 30000).catch(() => null)
// 目标会话必须 ≠ GUI 当前会话：点击已激活行 = 无切换 = 无 session-switch 边界采样
// （2026-12-13 T17 实测）。当前 label 从 panel 读，选列表里第一个异 label 的会话；
// 全同 label / 单会话实例则自建一个新会话（新会话 label 带时间戳，恒异）。
const currentLabel = await cdp.send('Runtime.evaluate', {
  expression: `(document.querySelector('[data-testid="panel-session-label"]')?.textContent || '').trim()`,
  returnByValue: true,
}).then((r) => String(r.result?.value ?? '')).catch(() => '')
let anySid = ''
let anyLabel = ''
for (const g of list?.groups ?? []) {
  for (const s of g.sessions ?? []) {
    const l = String(s.label ?? s.name ?? '')
    if (s?.id && l && l !== currentLabel) { anySid = s.id; anyLabel = l; break }
  }
  if (anySid) break
}
if (!anySid) {
  const created = await rt.call('session.create', { cwd: repoRoot, label: `t17-probe-${Date.now().toString(36)}` }, 120000).catch((err) => {
    console.error(`[t17] session.create 失败：${err.message}——前提不满足`); process.exit(3)
  })
  anySid = created?.session?.id ?? created?.sessionId ?? ''
  anyLabel = created?.session?.label ?? `t17-probe-${Date.now().toString(36)}`
  if (!anySid) { console.error('[t17] 实例无会话且自建失败——拒绝弃测'); process.exit(3) }
}
const switchMark = Date.now()
await rt.call('session.switch', { sessionId: anySid }, 30000).catch((err) => {
  console.error(`[t17] session.switch 失败：${err.message}——前提不满足`); process.exit(3)
})
// 真实 GUI 点击驱动 renderer 切换（边界采样的产生源）
{
  const clickExpr = `(() => {
    const anchors = [...document.querySelectorAll('[data-testid="default-project-anchor"], [data-testid^="project-anchor-"]')]
    for (const a of anchors) if (a.getAttribute('aria-expanded') === 'false') a.click()
    const rows = [...document.querySelectorAll('.session-item')]
    const hit = rows.find((r) => (r.getAttribute('aria-label') || '').includes(${JSON.stringify(anyLabel)}))
    if (hit) { hit.click(); return true }
    return rows.length
  })()`
  await cdp.send('Runtime.enable').catch(() => {})
  const clicked = await cdp.send('Runtime.evaluate', { expression: clickExpr, returnByValue: true }).then((r) => r.result?.value).catch(() => false)
  console.log(`[t17] sidebar click -> ${clicked}`)
}
const sample = await watch.waitFor(
  (s) => Number.isFinite(s.meta?.workingSetSizeKB) || s.meta?.trigger === 'session-switch',
  timeoutMs, switchMark, 'session-switch 边界采样行',
)
if (!sample) process.exit(3)
const missing = REQUIRED_SAMPLE_FIELDS.filter((k) => !Number.isFinite(sample.meta?.[k]))
if (missing.length > 0) {
  console.error(`[t17] heap-sample 行缺字段：${missing.join(' / ')}（F11 观测补强缺失）行=${sample.meta && JSON.stringify(sample.meta).slice(0, 400)}`)
  process.exit(1)
}
console.log(`[t17] heap-sample 行字段齐全：workingSetSizeKB=${sample.meta.workingSetSizeKB} `
  + `mainPartitionCount=${sample.meta.mainPartitionCount} virtualPartitionCount=${sample.meta.virtualPartitionCount} `
  + `foldStateCount=${sample.meta.foldStateCount} entryStateCount=${sample.meta.entryStateCount} `
  + `lruTrackedCount=${sample.meta.lruTrackedCount} totalMessages=${sample.meta.totalMessages}`)

// ② minidump 启动回填：合成 .dmp（形态 A 主夹具 + 形态 B 第二夹具）→ 真实模块直驱 →
// tmp 隔离 pendingDir/journal 新行断言（P-08-4：不再碰实例数据目录——原实现写真
// pendingDir 并把合成 crash 行永久留在真 crashes/main.jsonl，pid=探针进程的合成行与
// 真实崩溃行无差别 = 取证面污染）。两夹具共用同一 tmp journal：第二夹具回填时
// backfillMinidumpSummaries 从 journal 已有行读幂等集（真 journal 回读语义的 tmp 复刻），
// 新 dump 名仍被回填。
const backfillTmp = fs.mkdtempSync(path.join(os.tmpdir(), 't17-backfill-'))
const pendingDir = path.join(backfillTmp, 'crash-dumps', 'pending')
const journalPath = path.join(backfillTmp, 'logs', 'crashes', 'main.jsonl')
fs.mkdirSync(pendingDir, { recursive: true })

/** 单夹具回填断言：写入 → 直驱回填 → tmp journal 新增行与合成真值逐字段比对。 */
function runBackfillCase (variantLabel, dump) {
  const linesBefore = journalLines(journalPath).length
  const dumpPath = path.join(pendingDir, dump.name)
  fs.writeFileSync(dumpPath, dump.buffer)
  let appended
  try {
    appended = runBackfillChild(repoRoot, pendingDir, journalPath)
  } finally {
    try { fs.rmSync(dumpPath, { force: true }) } catch { /* tmp 整树在出口再清一遍 */ }
  }
  const newLines = journalLines(journalPath).slice(linesBefore)
  const hit = newLines
    .map((l) => { try { return JSON.parse(l) } catch { return null } })
    .find((e) => e?.minidumpSummary?.file === dump.name)
  if (appended < 1 || !hit) {
    throw new Error(`[t17] journal 未出现 ${variantLabel} 夹具的回填行（appended=${appended}，新增 ${newLines.length} 行）`)
  }
  const expect = dump.expect
  const summary = hit.minidumpSummary
  const problems = []
  if (hit.event !== expect.event) problems.push(`event=${hit.event}（期望 ${expect.event}）`)
  if (hit.reason !== expect.reason) problems.push(`reason=${hit.reason}（期望 ${expect.reason}）`)
  if (hit.layer !== expect.layer) problems.push(`layer=${hit.layer}（期望 ${expect.layer}，ptype=${expect.summary.ptype} 派生）`)
  if (summary.ptype !== expect.summary.ptype) problems.push(`ptype=${summary.ptype}（期望 ${expect.summary.ptype}）`)
  if (summary.pid !== expect.summary.pid) problems.push(`pid=${summary.pid}（期望 ${expect.summary.pid}）`)
  if (summary.v8OomLocation !== expect.summary.v8OomLocation) {
    problems.push(`v8OomLocation=${summary.v8OomLocation}（期望 ${expect.summary.v8OomLocation}）`)
  }
  if (summary.v8OomStackHead !== expect.summary.v8OomStackHead) {
    problems.push(`v8OomStackHead=${String(summary.v8OomStackHead).slice(0, 80)}（期望 ${expect.summary.v8OomStackHead}）`)
  }
  if (problems.length > 0) {
    throw new Error(`[t17] ${variantLabel} 回填行字段不符：${problems.join('; ')} 行=${JSON.stringify(hit).slice(0, 400)}`)
  }
  console.log(`[t17] ${variantLabel} 回填行断言过：${dump.name} → tmp journal ${hit.event}/${hit.reason}/${hit.layer} ptype/pid/v8OomLocation/v8OomStackHead 逐字往返`)
}

const t17Stack = 'at probe-t17 (fake.js:7:1)'
let backfillFailed = null
try {
  // 主夹具：形态 A（Crashpad SimpleStringDictionary 对齐布局，20 份真实 dump 的实形态；
  // 额外传非零 padByte 再验「对齐 padding 内容无关」）
  runBackfillCase('形态A对齐布局', {
    ...buildAlignedMinidump({
      ptype: 'renderer',
      pid: process.pid,
      oomLocation: `heap:InlineAllocator:0x${Date.now().toString(16)}`,
      oomStack: t17Stack,
      padByte: 0xAB,
    }),
    name: `probe-t17-synthetic-aligned-${Date.now().toString(36)}.dmp`,
  })
  // 第二夹具：形态 B（文本 k=v，同一 tmp journal —— 幂等集回读语义在 tmp 复刻）
  runBackfillCase('形态B文本', {
    ...buildTextMinidump({
      ptype: 'renderer',
      pid: process.pid,
      oomLocation: `heap:InlineAllocator:0x${(Date.now() + 1).toString(16)}`,
      oomStack: t17Stack,
    }),
    name: `probe-t17-synthetic-text-${Date.now().toString(36)}.dmp`,
  })
} catch (err) {
  backfillFailed = err
} finally {
  // tmp 隔离目录整树清理（合成 dump 与合成 journal 行都不留痕——P-08-4 收尾纪律）
  fs.rmSync(backfillTmp, { recursive: true, force: true })
}
if (backfillFailed) {
  console.error(backfillFailed.message)
  process.exit(backfillFailed instanceof RefusalError ? 3 : 1)
}
console.log(`[t17] 回填段零实例写入：pendingDir/journal 均在 tmp（${backfillTmp} 已清理），实例真 journal 未被触碰`)

cdp.close()
rt.ws.close()
console.log('FORENSICS_OK')
process.exit(0)
