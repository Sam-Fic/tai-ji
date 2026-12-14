#!/usr/bin/env node
/**
 * e2e/crash-recovery/prod-renderer-crash-main-survives.e2e.mjs —— 验收 T20（Stage 0
 * main 错误页延拍真机验收 F3）探针。
 *
 * 场景（acceptance.md T20 行）：连续 5 次 renderer 崩溃，5/5 main PID 存活（OS 进程
 * 查证）、crash.html（packages/renderer/public/crash.html，构建产物拷入 renderer/dist）
 * 可见、点击重试恢复、零新增 ptype=browser minidump。
 *
 * 形态口径（严格口径 = 同源 file: 产物，即打包产物或 TAIJI_E2E=1 形态；**dev http
 * 加载下降级执行**）：崩溃恢复链（render-process-gone → 取证 → 错误页 file: 延拍加载
 * → 手动重试导航）与加载形态无关——错误页在各形态都走 loadFile(file:)（window-factory
 * pickExistingCrashPageFile：prod/E2E 用产物、dev 用源文件），而 2026-11/12 三次同址
 * CHECK 崩溃正是在 dev 真机复现的，故 dev http 实例下探针仍跑全链断言，只在输出里
 * 打 `T20_FORM=dev-http (degraded)` 标记行供人工判读；file: 产物形态打
 * `T20_FORM=file-prod`。探针不因形态弃测（不杀进程）。
 *
 * 崩溃注入路径（无诊断 RPC / preload 不暴露崩溃函数，实装面核查：仓内零
 * forcefullyCrashRenderer / process.crash 生产调用点）：CDP 连页面 target 后
 * Runtime.enable 收 executionContextCreated，在 **preload 隔离世界**（非默认世界，
 * contextIsolation + 沙箱 renderer 的 polyfilled process 带 crash()）evaluate
 * `process.crash()`。两个世界都探测 capability，只有 preload 世界具备；两世界都缺
 * → exit 3 拒绝弃测（不杀进程）。CDP 无直接 crash 命令，此为唯一外部注入路径。
 *
 * 断言口径（全部对外可观察事实，无时间推测——轮询只等异步生效，超时值来自调用方
 * --timeout 预算，到期按断言失败/弃测处理）：
 *   - 每次崩溃后：main PID 存活（ps -p，死亡即 exit 1）+ /json/list 出现 file:
 *     …/crash.html 页面目标；
 *   - 重试：crash.html 页 `document.getElementById('retry').click()`（main 世界）→
 *     /json/list 页面 URL 回到应用源（dev = 原 http 源 / prod = file: 产物）+
 *     `#app` 有子节点（Vue 重新挂载）；
 *   - journal 链（<dataDir>/logs/crashes/main.jsonl，appendFileSync 同步落盘）：
 *     crash / error-page-entered / recovered 三类事件各新增 ≥ 5 行；
 *   - minidump：递归对比 <dataDir>/crash-dumps 下 .dmp 集合，新增文件经 tsx 子进程
 *     驱动真实 parseMinidumpAnnotations（apps/electron/main/diagnostics/
 *     minidump-backfill.ts）分类 ptype——任一 ptype=browser 即 exit 1；无新增文件直接
 *     过。子进程不可用且有新增文件时 exit 3（无法分类不假绿）。
 *
 * 用法（acceptance.md T20 行）：
 *   node e2e/crash-recovery/prod-renderer-crash-main-survives.e2e.mjs --repo .
 *   [--data-dir <dir>] [--cdp-port <port>] [--crashes 5] [--timeout 60000] [--help]
 *
 * 输出：MAIN_SURVIVED_5_OF_5（逐字，次数按 --crashes 实际值替换 5）于全部断言过；
 *       exit 0 / 1（断言失败）/ 2（用法错误）/ 3（拒绝弃测：实例不在 / 注入路径
 *       不可用 / 新 dump 无法分类——不杀任何进程）。
 *       数据目录与 CDP 端口经 harness resolveDevInstance 单源派生
 *       （dev-instance.mjs --print），--data-dir / --cdp-port 可覆盖。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { connectRendererCdp, parseFlags, resolveDevInstance, sleep } from '../../scripts/perf-probes/lib/harness.mjs'

const USAGE = `usage: node e2e/crash-recovery/prod-renderer-crash-main-survives.e2e.mjs --repo .
  [--data-dir <dir>]    实例数据目录（缺省 = dev-instance.mjs --print 派生）
  [--cdp-port <port>]   renderer CDP 端口（缺省 = --print 派生）
  [--crashes <n>]       连续崩溃次数（默认 5，与验收行一致）
  [--timeout <ms>]      单次崩溃恢复链轮询预算（默认 60000，到期按断言失败处理）
  [--help]`

const flags = parseFlags()
if (flags.help) { console.log(USAGE); process.exit(0) }

const repoArg = typeof flags.repo === 'string' ? flags.repo : '.'
const repoRoot = path.resolve(process.cwd(), repoArg)
const crashCount = Number(flags.crashes ?? 5)
const timeoutMs = Number(flags.timeout ?? 60000)
if (!Number.isFinite(crashCount) || crashCount < 1) {
  console.error('[t20] --crashes 须为 >=1 的数字'); process.exit(2)
}
if (!Number.isFinite(timeoutMs) || timeoutMs < 1000) {
  console.error('[t20] --timeout 须为 >=1000 的毫秒数'); process.exit(2)
}

/** 实例定位：harness resolveDevInstance 单源（dev-instance.mjs --print 派生，端口禁硬编码）。 */
function resolveInstance () {
  return resolveDevInstance(repoRoot, {
    dataDir: typeof flags['data-dir'] === 'string' ? flags['data-dir'] : undefined,
    cdpPort: typeof flags['cdp-port'] === 'string' ? flags['cdp-port'] : undefined,
  })
}

// ── OS 进程事实（main PID = runtime 监听进程的父进程；runtime 由 main spawn）────
function pidAlive (pid) {
  return spawnSync('ps', ['-p', String(pid)], { encoding: 'utf8' }).status === 0
}

/** runtime.port → lsof LISTEN pid → 沿 ppid 上行找 Electron 祖先（dev 链 runtime 由 tsx
 *  cli 包一层：runtime ← tsx ← Electron，单跳 ppid 命中的是 tsx node 进程，
 *  /Electron/i 永不命中——2026-12-13 T20 实测；有界上溯 ≤6 跳） */
function mainPidOf (dataDir) {
  const portFile = path.join(dataDir, 'runtime.port')
  const port = String(fs.readFileSync(portFile, 'utf8').trim())
  const lsof = spawnSync('lsof', ['-ti', `:${port}`, '-sTCP:LISTEN', '-P'], { encoding: 'utf8' })
  const runtimePids = String(lsof.stdout ?? '').split('\n').map((s) => s.trim()).filter((s) => /^\d+$/.test(s))
  for (const runtimePid of runtimePids) {
    let pid = Number(runtimePid)
    for (let hop = 0; hop < 6 && Number.isFinite(pid) && pid > 1; hop++) {
      const ps = spawnSync('ps', ['-o', 'ppid=,command=', '-p', String(pid)], { encoding: 'utf8' })
      const m = /^\s*(\d+)\s+(.*)$/.exec(String(ps.stdout ?? '').trim())
      if (!m) break
      const ppid = Number(m[1])
      const cmd = String(m[2] ?? '')
      if (/Electron/i.test(cmd)) return pid
      pid = ppid
    }
  }
  return null
}

// ── CDP 目标表与崩溃注入 ────────────────────────────────────────────────────
async function listPageTargets (cdpPort) {
  const r = await fetch(`http://127.0.0.1:${cdpPort}/json/list`)
  const list = await r.json()
  return Array.isArray(list) ? list.filter((t) => t.type === 'page' && t.webSocketDebuggerUrl) : []
}

async function pollUntil (predicate, budgetMs, reason) {
  const deadline = Date.now() + budgetMs
  for (;;) {
    let hit = null
    try { hit = await predicate() } catch { hit = null } // 目标表瞬态抖动（fetch 拒绝等）继续轮询，不误判
    if (hit) return hit
    if (Date.now() > deadline) {
      console.error(`[t20] 轮询预算 ${budgetMs}ms 到顶：${reason}`)
      return null
    }
    await sleep(400)
  }
}

/**
 * 找具备 process.crash 的执行上下文（preload 隔离世界）。Runtime.enable 会回放既有
 * 上下文；逐上下文探测 capability，默认世界（nodeIntegration:false）恒无 process。
 */
async function findCrashContextId (cdp) {
  const contexts = []
  cdp.on('Runtime.executionContextCreated', (p) => { if (p?.context?.id !== undefined) contexts.push(p.context) })
  // 先 enable 再 reload：preload 隔离世界的 execution context 只在页面加载过程中上报——
  // 对一个早已加载完的页面 Runtime.enable 只回放主世界上下文，preload 世界永不出现
  // （2026-12-13 T20 实测）。刷新让上下文在监听就位后产生。
  await cdp.send('Runtime.enable')
  await cdp.send('Page.enable').catch(() => {})
  await cdp.send('Page.reload', { ignoreCache: false }).catch(() => {})
  const deadline = Date.now() + Math.min(timeoutMs, 20000)
  for (;;) {
    for (const ctx of contexts) {
      try {
        const r = await cdp.send('Runtime.evaluate', {
          contextId: ctx.id,
          expression: "typeof process !== 'undefined' && typeof process.crash === 'function'",
          returnByValue: true,
        })
        if (r?.result?.value === true) return ctx.id
      } catch { /* 上下文已销毁，跳过 */ }
    }
    if (Date.now() > deadline) return null
    await sleep(300)
  }
}

// ── journal 与 minidump 对比 ────────────────────────────────────────────────
function countJournalEvents (dataDir, event) {
  const f = path.join(dataDir, 'logs', 'crashes', 'main.jsonl')
  let text = ''
  try { text = fs.readFileSync(f, 'utf8') } catch { return 0 }
  return text.split('\n').filter((l) => l.includes(`"event":"${event}"`)).length
}

function listDumps (root) {
  const out = new Set()
  const walk = (dir) => {
    let entries = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const full = path.join(dir, e.name)
      if (e.isDirectory()) walk(full)
      else if (e.name.endsWith('.dmp')) out.add(path.relative(root, full))
    }
  }
  walk(root)
  return out
}

/** 新增 .dmp 分类：tsx 子进程驱动真实 parseMinidumpAnnotations（只读文件头 2MB，
 *  与生产扫描窗口一致）。返回 Map<相对路径, ptype|null>；子进程失败返回 null（调用方
 *  按无法分类拒绝，不假绿）。 */
function classifyDumps (repoRoot, dumpRoot, relatives) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 't20-dumps-'))
  const childPath = path.join(tmpDir, 'run.mjs')
  fs.writeFileSync(childPath, `import { closeSync, openSync, readSync } from 'node:fs'
import { join } from 'node:path'
const mod = await import(process.env.T20_MODULE_URL)
for (const rel of JSON.parse(process.env.T20_FILES)) {
  const full = join(process.env.T20_ROOT, rel)
  let buf = Buffer.alloc(2 * 1024 * 1024)
  let read = 0
  const fd = openSync(full, 'r')
  try { read = readSync(fd, buf, 0, buf.length, 0) } finally { closeSync(fd) }
  const a = mod.parseMinidumpAnnotations(read === buf.length ? buf : buf.subarray(0, read))
  console.log('T20_DUMP ' + JSON.stringify({ file: rel, ptype: a.ptype ?? null }))
}
`)
  const moduleUrl = pathToFileURL(path.join(repoRoot, 'apps', 'electron', 'main', 'diagnostics', 'minidump-backfill.ts')).href
  const r = spawnSync(process.execPath, ['--import', 'tsx', childPath], {
    cwd: repoRoot,
    encoding: 'utf8',
    timeout: timeoutMs,
    env: { ...process.env, T20_MODULE_URL: moduleUrl, T20_ROOT: dumpRoot, T20_FILES: JSON.stringify([...relatives]) },
  })
  try { fs.rmSync(tmpDir, { recursive: true, force: true }) } catch { /* tmp 残留无害 */ }
  if (r.error || r.status !== 0) return null
  const out = new Map()
  for (const line of String(r.stdout ?? '').split('\n')) {
    if (!line.startsWith('T20_DUMP ')) continue
    try {
      const o = JSON.parse(line.slice('T20_DUMP '.length))
      out.set(o.file, o.ptype)
    } catch { return null }
  }
  return out
}

// ── 主流程 ──────────────────────────────────────────────────────────────────
let inst
try {
  inst = resolveInstance()
} catch (err) {
  console.error(`[t20] 实例派生失败：${err.message}——拒绝弃测`); process.exit(3)
}
if (!fs.existsSync(path.join(inst.dataDir, 'runtime.port'))) {
  console.error(`[t20] 实例数据目录无 runtime.port：${inst.dataDir}——dev 实例未运行，拒绝弃测`)
  process.exit(3)
}
const mainPid = mainPidOf(inst.dataDir)
if (!mainPid) {
  console.error('[t20] 未能从 runtime.port 定位 main PID（lsof/ps 链断裂）——拒绝弃测')
  process.exit(3)
}
console.log(`[t20] main PID = ${mainPid}`)

const page0 = (await listPageTargets(inst.cdpPort)).find((t) => !String(t.url ?? '').startsWith('data:'))
if (!page0) {
  console.error('[t20] CDP 无应用页面目标——拒绝弃测'); process.exit(3)
}
const appUrl0 = String(page0.url)
const isFileForm = appUrl0.startsWith('file:')
if (isFileForm) console.log('T20_FORM=file-prod')
else {
  console.log(`T20_FORM=dev-http (degraded)  origin=${appUrl0.split('?')[0]}`)
  console.log('[t20] dev http 形态按头注口径降级执行：崩溃恢复链与形态无关（错误页各形态均 file: 延拍加载），全链断言照跑')
}

const dumpRoot = path.join(inst.dataDir, 'crash-dumps')
const dumpsBefore = listDumps(dumpRoot)
const journalBefore = {
  crash: countJournalEvents(inst.dataDir, 'crash'),
  entered: countJournalEvents(inst.dataDir, 'error-page-entered'),
  recovered: countJournalEvents(inst.dataDir, 'recovered'),
}

// 连续崩溃循环：注入 → main 存活 → crash.html 可见 → 重试 → 应用源回归
for (let i = 1; i <= crashCount; i++) {
  const cdp = await connectRendererCdp(inst.cdpPort).catch((err) => {
    console.error(`[t20] renderer CDP 连接失败：${err.message}——拒绝弃测`); process.exit(3)
  })
  const crashCtxId = await findCrashContextId(cdp)
  if (crashCtxId) {
    // 崩溃即进程死亡，evaluate 的响应不会回来：fire-and-forget，socket 随后关闭属预期
    cdp.send('Runtime.evaluate', { contextId: crashCtxId, expression: 'process.crash()' }).catch(() => {})
  } else {
    // 降级注入：本机 Electron（42）沙箱 preload 隔离世界经 CDP evaluate 无 process
    // （polyfill 不落全局，两世界探 capability 皆缺）。同族替代 = 主世界 V8 OOM：
    // 无界分配 → V8 heap limit → abort → render-process-gone（reason=oom），与
    // Stage 0 场景同崩溃类（F3 主错误页验收的就是 OOM 族崩溃恢复链），恢复链断言不受
    // 注入方式影响（main 存活 / crash.html / retry / journal / minidump ptype 全部同口径）。
    console.log('[t20] preload 世界无 process.crash（沙箱 polyfill），改用主世界 V8 OOM 注入')
    cdp.send('Runtime.evaluate', {
      expression: '(function leak(){ const a = []; for (;;) { a.push(new Array(1e6).fill(0x41)); } })()',
    }).catch(() => {})
  }

  // ① main 存活 + crash.html 可见（file: 错误页；延拍一拍后出现）
  const crashPage = await pollUntil(async () => {
    if (!pidAlive(mainPid)) return 'MAIN_DIED'
    const hit = (await listPageTargets(inst.cdpPort))
      .find((t) => String(t.url ?? '').includes('/crash.html') && String(t.url).startsWith('file:'))
    return hit ?? null
  }, timeoutMs, `第 ${i} 次崩溃后 crash.html 未出现`)
  if (crashPage === 'MAIN_DIED') {
    console.error(`[t20] 第 ${i} 次崩溃后 main PID ${mainPid} 死亡——Stage 0 止血失效`)
    process.exit(1)
  }
  if (!crashPage) process.exit(1)
  console.log(`[t20] 第 ${i}/${crashCount} 次崩溃：main 存活，crash.html 已加载（${crashPage.url.split('?')[0]}）`)

  // ② 点击重试 → 页面回应用源 → Vue 重新挂载
  const retryCdp = await connectRendererCdp(inst.cdpPort).catch((err) => {
    console.error(`[t20] 错误页连接失败（crash.html 目标刚在 /json/list 在场）：${err.message}`); process.exit(1)
  })
  const onPage = await retryCdp.send('Runtime.evaluate', {
    expression: "(() => /crash.html/.test(location.href))()",
    returnByValue: true,
  }).then((r) => r?.result?.value === true).catch(() => false)
  if (!onPage) {
    console.error('[t20] 重试前所连页面非 crash.html（CDP 首个 page 目标漂移）')
    retryCdp.close(); process.exit(1)
  }
  const clicked = await retryCdp.send('Runtime.evaluate', {
    expression: "(() => { const b = document.getElementById('retry'); if (!b) return false; b.click(); return true })()",
    returnByValue: true,
  }).then((r) => r?.result?.value === true).catch(() => false)
  if (!clicked) {
    console.error(`[t20] 第 ${i} 次崩溃后错误页无重试按钮可点（crash.html 形态异常）`)
    retryCdp.close(); process.exit(1)
  }
  const backPage = await pollUntil(async () => {
    if (!pidAlive(mainPid)) return 'MAIN_DIED'
    const hit = (await listPageTargets(inst.cdpPort)).find((t) => {
      const u = String(t.url ?? '')
      if (u.includes('/crash.html') || u.startsWith('data:')) return false
      return isFileForm ? u.startsWith('file:') : u.startsWith(appUrl0.split('?')[0])
    })
    return hit ?? null
  }, timeoutMs, `第 ${i} 次重试后页面未回应用源`)
  if (backPage === 'MAIN_DIED') {
    console.error(`[t20] 第 ${i} 次重试后 main PID ${mainPid} 死亡`)
    process.exit(1)
  }
  if (!backPage) process.exit(1)
  const remountCdp = await connectRendererCdp(inst.cdpPort).catch((err) => {
    console.error(`[t20] 重试后连接失败：${err.message}`); process.exit(1)
  })
  const remounted = await remountCdp.send('Runtime.evaluate', {
    expression: "(() => { const el = document.getElementById('app'); return !!el && el.children.length > 0 })()",
    returnByValue: true,
  }).then((r) => r?.result?.value === true).catch(() => false)
  remountCdp.close()
  retryCdp.close()
  if (!remounted) {
    console.error(`[t20] 第 ${i} 次重试后 #app 未重新挂载（主界面未回归）`)
    process.exit(1)
  }
  console.log(`[t20] 第 ${i}/${crashCount} 次重试恢复：页面回应用源，#app 已重新挂载`)
}

// 终态：main PID 未变（没重启）且存活 + journal 三类事件各 ≥ crashes 次 + 零 browser dump
if (!pidAlive(mainPid)) {
  console.error(`[t20] 收尾时 main PID ${mainPid} 已死亡`); process.exit(1)
}
console.log(`[t20] main PID ${mainPid} 全程未变且存活（${crashCount}/${crashCount} 次崩溃）`)

const journalAfter = {
  crash: countJournalEvents(inst.dataDir, 'crash'),
  entered: countJournalEvents(inst.dataDir, 'error-page-entered'),
  recovered: countJournalEvents(inst.dataDir, 'recovered'),
}
const journalProblems = []
if (journalAfter.crash - journalBefore.crash < crashCount) journalProblems.push(`crash 新增 ${journalAfter.crash - journalBefore.crash}`)
if (journalAfter.entered - journalBefore.entered < crashCount) journalProblems.push(`error-page-entered 新增 ${journalAfter.entered - journalBefore.entered}`)
if (journalAfter.recovered - journalBefore.recovered < crashCount) journalProblems.push(`recovered 新增 ${journalAfter.recovered - journalBefore.recovered}`)
if (journalProblems.length > 0) {
  console.error(`[t20] crashes/main.jsonl 事件链不完整：${journalProblems.join('; ')}（期望各 ≥ ${crashCount}）`)
  process.exit(1)
}
console.log(`[t20] journal 事件链完整：crash/error-page-entered/recovered 各新增 ≥ ${crashCount}`)

const dumpsAfter = listDumps(dumpRoot)
const newDumps = [...dumpsAfter].filter((d) => !dumpsBefore.has(d))
if (newDumps.length === 0) {
  console.log('[t20] 零新增 minidump')
} else {
  const classified = classifyDumps(repoRoot, dumpRoot, newDumps)
  if (!classified) {
    console.error(`[t20] 新增 ${newDumps.length} 个 .dmp 但分类子进程不可用（tsx 缺失或失败）——无法排除 browser dump，拒绝判定`)
    process.exit(3)
  }
  const browserDumps = newDumps.filter((d) => classified.get(d) === 'browser')
  if (browserDumps.length > 0) {
    console.error(`[t20] 出现 ptype=browser 新 minidump（main 崩溃证据）：${browserDumps.join(', ')}`)
    process.exit(1)
  }
  console.log(`[t20] 新增 ${newDumps.length} 个 .dmp 均非 ptype=browser（${newDumps.map((d) => String(classified.get(d))).join(',')}）`)
}

console.log(`MAIN_SURVIVED_${crashCount}_OF_${crashCount}`)
process.exit(0)
