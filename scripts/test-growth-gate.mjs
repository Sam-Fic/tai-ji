#!/usr/bin/env node
/**
 * test-growth-gate.mjs —— 测试耗时增长快照门（L4'）。
 *
 * 判什么：diff 触达包的「默认档测试文件数（files）+ 每文件套件时间（fileSeconds）+
 * 包总套件时间（suiteSeconds）」相对已提交快照的增长。补既有防线不覆盖的两类增量劣化：
 * 缓漂（每次多几个小文件）与同文件用例膨胀（往大文件里多加用例）。
 *
 * 快照 schema（单一事实源 = scripts/test-growth-snapshot.json，随校准轮更新入库）：
 *   _meta.machineClass             标定机型号（sysctl hw.model 原值）；"PENDING-CALIBRATION"
 *                                  = 未校准占位，门恒 SKIP
 *   _meta.loadBand                 1 分钟负载上限（load1 超带 → SKIP，防负载失真污染耗时判定）
 *   _meta.noise.suiteSecondsFloor  包总量 delta 的噪声下限（超出仅 WARN 不 FAIL）
 *   _meta.noise.perPkgSuiteSecondsRange / observedMaxRange
 *                                  校准轮各包 N 连测 suiteSeconds 极差与全包最大值
 *                                  （阈值复核依据，判定链路不消费）
 *   _meta.calibratedAt / rounds    校准日期（ISO 日期）与每包连测轮数
 *   _meta.skipPkgs[]               校准时零收集的包（无基线条目；门运行时按零收集动态跳过）
 *   _meta.updates[]                放宽审计痕迹 { date, reason, keys }（带 reason 的
 *                                  accept 上调追加；防的是静默放宽，不是安全边界）
 *   packages[<pkgDir>]             { files, fileSeconds: {<测试文件>: 秒}, suiteSeconds, measuredAt }
 *
 * 用法：
 *   node scripts/test-growth-gate.mjs [--base <ref>] [--accept] [--reason <text>] [--accept-keys <pkg,...>]
 *   node scripts/test-growth-gate.mjs --calibrate [--rounds <n>] [--only <pkg,...>]
 *
 * --calibrate（校准轮，生成/续测基线快照；与 --base/--accept 族互斥）：
 *   清单 = 全部带 test script 的 workspace 包（前缀族与 packageForFile 同源）；逐包 N 连测
 *   （默认 3，同包背靠背、包间串行），任一包任一轮 FAIL 即停（基线必须全绿）。每包聚合
 *   files/suiteSeconds 取轮间中位数、fileSeconds 取「全部轮次都出现的文件」的每文件中位数，
 *   极差落 _meta.noise。零收集包登记 _meta.skipPkgs 不设基线。安静窗（load1<15 且 load5<20）
 *   不满足或测量中途 load1>15 → 停止；已完成包逐包落盘（machineClass 保持 PENDING 占位，
 *   门不误启用），重跑同命令自动续测。中途负载护栏阈值 = loadBand 全局口径 15。
 *
 * 退出码：0 = PASS 或 SKIP（SKIP 必 WARN 出声）；1 = FAIL / accept 拒绝；2 = 用法/环境错误。
 * 输出末行固定 `[test-growth-gate] status=PASS|SKIP|FAIL`（quality-gates 接线据此区分 PASS 与 SKIP）；
 * --calibrate 复用同一语义（完成 → PASS；安静窗/测量停止 → FAIL + 恢复动作）。
 *
 * 行为要点：
 * - 环境前置：快照缺失/未校准、machineClass 不一致、负载超带 → SKIP + WARN（不判红，
 *   防跨机器/失真环境假红）；TAIJI_TEST_INTEGRATION / TAIJI_TEST_DOMAIN 非空 → 从子进程
 *   env 剥离并 WARN（两者会改变测试收集集合，默认档口径必须干净），不 SKIP。
 * - 选包：git diff --name-only <base> 按路径归属包（node 自实现，前缀见 packageForFile）；
 *   共享收集输入（domain-map / test-guard 工厂 / fs 池登记 / 根 vitest.config.ts /
 *   scripts/test-guard/*）命中 → 全包触发 + WARN（收集集合可能全体漂移，保守策略）。
 * - 测量：每触达包跑 `pnpm --filter ./<pkg> run test`（包自己的 test 入口，不绕过，避免
 *   pool/配置口径漂移）；跑前删该包 junit 并记起点，跑后校验 mtime ≥ 起点（防子集运行
 *   污染）；junit 缺失/解析失败 = 该包 FAIL；零收集包（vitest "No test files found"）
 *   登记 skip 不判失败。
 * - 判定：files 增长 > +1 FAIL（恰 +1 PASS + WARN 提示并簇）；fileSeconds 只比较两侧都
 *   存在的同名文件，delta > max(1s, 基线 20%) FAIL；suiteSeconds delta 超噪声下限仅 WARN；
 *   快照无该包条目 → 首见登记为基线（PASS + WARN 新基线）。
 * - accept 状态机：无 --reason 的 --accept 只写 min(snapshot, current)（收紧，无需理由；
 *   files/fileSeconds 逐项/suiteSeconds 取小者，快照独有文件的基线保留）；带 --reason +
 *   --accept-keys 的 accept 才允许指定包上调并追加 _meta.updates 留痕；无 reason 上调
 *   → 拒绝 exit 1。accept-keys（带 reason）覆盖的包其违规视为本次裁决已接受，不计 FAIL。
 */
import { spawnSync } from 'node:child_process'
import { readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const SNAPSHOT_REL = 'scripts/test-growth-snapshot.json'

// ── 校准轮常量 ───────────────────────────────────────────────────────────
// 安静窗口径：1 分钟负载 <15 且 5 分钟 <20（设计 §4.7）；15 同时写进 _meta.loadBand
// 作为门运行时的全局口径（本机安静线 1min<15）。测量中途护栏复用 15。
const CALIB_LOAD_BAND = 15
const CALIB_LOAD5_MAX = 20
// 校准写入的噪声下限保持占位值（包总量 delta 仅 WARN 档）
const CALIB_SUITE_SECONDS_FLOOR = 5
// 校准轮的预构建：pi-subagent-cli 的门控 e2e 依赖 dist/main.js，默认档是否触达不影响，
// 测前 build 一次保险（key = 包目录，value = pnpm --filter 的包名）。
const PREBUILD_BY_PKG = { 'packages/pi-subagent-cli': '@zhushanwen/pi-subagent-cli' }

// 共享收集输入：任一变更会漂移全部包的默认档收集集合 → 全包触发（保守，WARN 说明）。
// 前缀 forms 与精确文件分开登记（scripts/test-guard/ 是目录段，其余是仓库根精确路径）。
const SHARED_INPUT_FILES = [
  'docs/testing/domain-map.json',
  'test-guard/factory.ts',
  'test-guard/integration-fs-pool.json',
  'vitest.config.ts',
]
const SHARED_INPUT_PREFIXES = ['scripts/test-guard/']

// 会改变 vitest 收集集合的 env（TAIJI_TEST_INTEGRATION：门控池真跑；TAIJI_TEST_DOMAIN：域触发）。
// runtime 默认 121 文件、门开 295 文件——不剥离则测的不是默认档，快照比对失真。
const COLLECTION_ENV_KEYS = ['TAIJI_TEST_INTEGRATION', 'TAIJI_TEST_DOMAIN']

// quality-gates 接线消费：从门输出区分 PASS 与 SKIP（exit 0 的两种语义）
export const STATUS_RE = /^\[test-growth-gate\] status=(PASS|SKIP|FAIL)/m

function usageError(msg) {
  const err = new Error(`用法错误：${msg}`)
  err.exitCode = 2
  return err
}

export function parseArgs(argv) {
  const out = { base: null, accept: false, reason: null, acceptKeys: null, calibrate: false, rounds: 3, only: null }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--base') {
      out.base = argv[++i]
      if (!out.base) throw usageError('--base 需要一个 ref 参数')
    } else if (a === '--accept') {
      out.accept = true
    } else if (a === '--reason') {
      out.reason = argv[++i]
      if (!out.reason) throw usageError('--reason 需要一段理由文本（上调留痕 _meta.updates 用）')
    } else if (a === '--accept-keys') {
      out.acceptKeys = argv[++i]
      if (!out.acceptKeys) throw usageError('--accept-keys 需要包目录列表（逗号分隔，如 packages/runtime）')
    } else if (a === '--calibrate') {
      out.calibrate = true
    } else if (a === '--rounds') {
      const n = Number(argv[++i])
      if (!argv[i] || !Number.isInteger(n) || n < 1) throw usageError('--rounds 需要一个 ≥1 的整数（每包连测轮数）')
      out.rounds = n
    } else if (a === '--only') {
      out.only = argv[++i]
      if (!out.only) throw usageError('--only 需要包目录列表（逗号分隔，如 packages/runtime）——校准批次缩小用')
    } else {
      throw usageError(`未知参数：${a}。用法：node scripts/test-growth-gate.mjs [--base <ref>] [--accept] [--reason <text>] [--accept-keys <pkg,...>] | --calibrate [--rounds <n>] [--only <pkg,...>]`)
    }
  }
  out.acceptKeys = out.acceptKeys ? out.acceptKeys.split(',').map((s) => s.trim()).filter(Boolean) : null
  out.only = out.only ? out.only.split(',').map((s) => s.trim()).filter(Boolean) : null
  if (out.calibrate) {
    for (const [flag, set] of [['--base', out.base], ['--accept', out.accept], ['--reason', out.reason], ['--accept-keys', out.acceptKeys]]) {
      if (set) throw usageError(`--calibrate 与 ${flag} 互斥（校准生成基线，不与门判定/accept 混用）`)
    }
  } else {
    if (out.rounds !== 3) throw usageError('--rounds 需与 --calibrate 同用')
    if (out.only) throw usageError('--only 需与 --calibrate 同用（门判定按 diff 选包，不接受手工清单）')
  }
  if (out.acceptKeys && !out.accept) throw usageError('--accept-keys 需与 --accept 同用（单独传 keys 无写入动作）')
  if (out.reason && !out.accept) throw usageError('--reason 需与 --accept 同用')
  if (out.acceptKeys && !out.reason) throw usageError('--accept-keys 指定包上调必须附 --reason "<理由>"（留痕 _meta.updates）')
  return out
}

/** diff 文件路径 → 所属包目录（不在任何包前缀下返回 null）。node 自实现，不读 git。
 *  apps/electron/main 无独立 package.json，按 apps/electron 壳包归属；extensions 与
 *  resources/plugins 是两级/三级目录（pnpm workspace glob：extensions/<组>/*）。 */
export function packageForFile(rel) {
  let m = rel.match(/^packages\/([^/]+)\//)
  if (m) return `packages/${m[1]}`
  m = rel.match(/^extensions\/[^/]+\/[^/]+\//)
  if (m) return rel.slice(0, m[0].length - 1)
  m = rel.match(/^resources\/plugins\/([^/]+)\//)
  if (m) return `resources/plugins/${m[1]}`
  if (/^apps\/electron\/main\//.test(rel)) return 'apps/electron'
  m = rel.match(/^apps\/([^/]+)\//)
  if (m) return `apps/${m[1]}`
  return null
}

function sharedInputHit(rel) {
  return SHARED_INPUT_FILES.includes(rel) || SHARED_INPUT_PREFIXES.some((p) => rel.startsWith(p))
}

/** 包 → junit 落点。apps/electron 的 test script（test:main）cd main 后跑 vitest，
 *  factory 注入的 junit 相对路径落在 main/test-results/；其余包落各自包目录。 */
export function junitRelPathForPkg(pkg) {
  if (pkg === 'apps/electron') return 'apps/electron/main/test-results/vitest-junit.xml'
  return `${pkg}/test-results/vitest-junit.xml`
}

/** junit XML → { files, fileSeconds, suiteSeconds }；零 <testsuite> 元素 = null（解析失败，
 *  由调用方判 FAIL——vitest 正常落盘至少含一个 testsuite）。零依赖正则解析，不引新依赖。 */
export function parseJunitXml(xml) {
  const fileSeconds = {}
  let files = 0
  let suiteSeconds = 0
  for (const m of xml.matchAll(/<testsuite\b[^>]*>/g)) {
    const tag = m[0]
    files += 1
    const name = tag.match(/\bname="([^"]*)"/)?.[1] ?? '(unnamed)'
    const time = tag.match(/\btime="([0-9]+(?:\.[0-9]+)?)"/)
    const secs = time ? Number(time[1]) : 0
    fileSeconds[name] = secs
    suiteSeconds += secs
  }
  if (files === 0) return null
  return { files, fileSeconds, suiteSeconds: Math.round(suiteSeconds * 1000) / 1000 }
}

/** 从 loadavg 原文提取 1 分钟负载。darwin sysctl 形如 "{ 12.34 5.67 8.90 }"，
 *  linux /proc/loadavg 形如 "0.12 0.34 0.56 1/123 45"——首个小数即 1 分钟值。 */
export function load1FromLoadavg(raw) {
  const m = String(raw ?? '').match(/([0-9]+\.[0-9]+)/)
  return m ? Number(m[1]) : null
}

/** 单包判定（与快照 packages[<pkg>] 条目比较）。返回 { status, violations, warns, isBaseline }。
 *  files 增长 > +1 FAIL（恰 +1 PASS + WARN 提示并簇）；fileSeconds 阈值 = max(1s, 基线 20%)，
 *  只比较两侧都存在的同名文件（文件改名/拆分退化为 files 计数，语义靠 review）；
 *  suiteSeconds 只 WARN（总量被噪声与文件增删混合，不作主判据）；无基线 = 首见新基线。 */
export function judgePackage(current, baseline, noise) {
  const violations = []
  const warns = []
  if (!baseline) {
    return { status: 'PASS', violations, warns: ['新基线：快照无该包条目，本次测量登记为基线'], isBaseline: true }
  }
  const fileDelta = current.files - baseline.files
  if (fileDelta > 1) {
    violations.push({
      message: `files ${baseline.files} → ${current.files}（+${fileDelta}，超 +1 阈值）`,
      fix: '恢复动作：并簇测试文件 / 缩减新增文件数；确需放宽：node scripts/test-growth-gate.mjs --accept --reason "<理由>" --accept-keys <pkg,...>',
    })
  } else if (fileDelta === 1) {
    warns.push(`files +1（${baseline.files} → ${current.files}）：未超阈值，建议后续新增并入既有文件`)
  }
  const offenders = []
  for (const [name, cur] of Object.entries(current.fileSeconds ?? {})) {
    const base = baseline.fileSeconds?.[name]
    if (base === undefined) continue
    const threshold = Math.max(1, base * 0.2)
    const delta = cur - base
    if (delta > threshold) {
      offenders.push(`  ${name}：${base.toFixed(2)}s → ${cur.toFixed(2)}s（delta +${delta.toFixed(2)}s > 阈值 ${threshold.toFixed(2)}s）`)
    }
  }
  if (offenders.length > 0) {
    violations.push({
      message: `同文件套件耗时超阈（同文件用例膨胀检测）：\n${offenders.join('\n')}`,
      fix: '恢复动作：缩减该文件新增用例规模 / 并簇到既有同 SUT 文件；确需放宽：--accept --reason "<理由>" --accept-keys <pkg,...>',
    })
  }
  const floor = noise?.suiteSecondsFloor
  if (Number.isFinite(floor) && current.suiteSeconds - baseline.suiteSeconds > floor) {
    warns.push(`suiteSeconds +${(current.suiteSeconds - baseline.suiteSeconds).toFixed(2)}s 超噪声下限 ${floor}s（仅提示，不判红）`)
  }
  return { status: violations.length > 0 ? 'FAIL' : 'PASS', violations, warns, isBaseline: false }
}

/** 无 reason accept 的写入规则：min(snapshot, current)。fileSeconds 逐文件取小者；
 *  快照独有文件的基线保留（删文件不抹基线，重建同名文件仍被棘轮约束）；
 *  current 独有文件不写入（写入即上调，须走 reason + accept-keys）。 */
export function tightenEntry(baseline, current, measuredAt) {
  const fileSeconds = {}
  for (const [name, v] of Object.entries(baseline.fileSeconds ?? {})) {
    const cur = current.fileSeconds?.[name]
    fileSeconds[name] = cur === undefined ? v : Math.min(v, cur)
  }
  return {
    files: Math.min(baseline.files, current.files),
    fileSeconds,
    suiteSeconds: Math.min(baseline.suiteSeconds, current.suiteSeconds),
    measuredAt,
  }
}

/** 是否存在硬指标上调（files / 同名 fileSeconds 超过快照）。suiteSeconds 是噪声量
 *  （WARN 档判据），不参与上调拒绝。 */
export function detectRaise(baseline, current) {
  if (current.files > baseline.files) return true
  for (const [name, cur] of Object.entries(current.fileSeconds ?? {})) {
    const base = baseline.fileSeconds?.[name]
    if (base !== undefined && cur > base) return true
  }
  return false
}

function entryFromCurrent(current, measuredAt) {
  return { files: current.files, fileSeconds: { ...current.fileSeconds }, suiteSeconds: current.suiteSeconds, measuredAt }
}

/** 单包测量：删 junit → 记起点 → 跑包自己的 test 入口 → 校验新鲜 → 解析。
 *  返回 { kind:'ok', current } | { kind:'skip' } | { kind:'fail', violations }。 */
function measurePackage(deps, pkg, childEnv) {
  const pkgJson = deps.readJson(`${pkg}/package.json`)
  if (!pkgJson || !pkgJson.scripts?.test) {
    return {
      kind: 'fail',
      violations: [{
        message: `包 ${pkg} 缺 package.json 或无 test script——增长门用包自己的 test 入口测量，不绕过。` +
          '恢复：补 test script（vitest run + junit reporter），或确认该目录不应按包触达',
      }],
    }
  }
  const junitRel = junitRelPathForPkg(pkg)
  deps.rmFile(junitRel)
  const startMs = deps.nowMs()
  const r = deps.exec('pnpm', ['--filter', `./${pkg}`, 'run', 'test'], '', childEnv)
  if (r.error) {
    return {
      kind: 'fail',
      violations: [{
        message: `pnpm 执行异常（${r.error.message}）：${pkg} 未能测量（status=${r.status ?? '无'}）。常见根因：spawnSync 输出管道溢出（ENOBUFS，测试输出超 maxBuffer）或 pnpm 不在 PATH。恢复：前者核对该包 stderr 刷屏源，后者确保 node 版本管理器环境已加载`,
      }],
    }
  }
  const out = (r.stdout || '') + (r.stderr || '')
  if (r.status !== 0 && out.includes('No test files found')) return { kind: 'skip' }
  if (r.status !== 0) {
    const tail = out.trim().split('\n').slice(-8).join('\n    ')
    return {
      kind: 'fail',
      violations: [{
        message: `包测试运行失败（exit ${r.status}）——失败轮的 junit 不构成有效耗时证据（校准基线必须全绿；门判定拒绝红灯轮测量）。输出尾部：\n    ${tail}`,
        fix: `恢复：单独跑 pnpm --filter ./${pkg} run test 修至全绿后重跑本门`,
      }],
    }
  }
  const mtime = deps.mtimeMs(junitRel)
  if (mtime === null || mtime < startMs) {
    return {
      kind: 'fail',
      violations: [{
        message: `junit ${junitRel} 缺失或早于本轮起点（mtime=${mtime ?? '无'} < 起点 ${startMs}）——测量被污染（子集运行 / junit 未落盘）。` +
          `恢复：单独跑 pnpm --filter ./${pkg} run test 产出完整 junit 后重跑本门`,
      }],
    }
  }
  const xml = deps.readText(junitRel)
  const parsed = xml === null ? null : parseJunitXml(xml)
  if (!parsed) {
    return {
      kind: 'fail',
      violations: [{
        message: `junit ${junitRel} 解析失败（无 <testsuite> 元素）——reporter 配置漂移。` +
          '恢复：核对该包 vitest config 的 junit reporter（taijiTestConfig DEFAULTS 统一注入）',
      }],
    }
  }
  return { kind: 'ok', current: { ...parsed, measuredAt: new Date(deps.nowMs()).toISOString() } }
}

// ── 校准轮（--calibrate）────────────────────────────────────────────────

export function round3(n) {
  return Math.round(n * 1000) / 1000
}

/** 偶数个取中间两值均值（轮数奇偶都可用）。 */
export function median(nums) {
  const s = [...nums].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}

/** load5 = loadavg 原文第二个小数（darwin "{ a b c }" / linux "a b c ..."同构）。 */
export function load5FromLoadavg(raw) {
  const m = String(raw ?? '').match(/([0-9]+\.[0-9]+).*?([0-9]+\.[0-9]+)/)
  return m ? Number(m[2]) : null
}

/**
 * N 轮测量聚合（校准快照条目）。files / suiteSeconds = 轮间中位数；fileSeconds 只收
 * 「全部轮次都出现」的文件（单轮时有时无 = 收集不稳定，不入表，files 计数不受影响），
 * 每文件取轮间中位数；suiteSecondsRange = 轮间极差（噪声复核依据，落 _meta.noise）。
 */
export function aggregateRounds(rounds) {
  const commonNames = Object.keys(rounds[0].fileSeconds).filter((name) => rounds.every((r) => r.fileSeconds[name] !== undefined))
  const fileSeconds = {}
  for (const name of commonNames) fileSeconds[name] = round3(median(rounds.map((r) => r.fileSeconds[name])))
  const secs = rounds.map((r) => r.suiteSeconds)
  return {
    files: median(rounds.map((r) => r.files)),
    fileSeconds,
    suiteSeconds: round3(median(secs)),
    suiteSecondsRange: round3(Math.max(...secs) - Math.min(...secs)),
  }
}

/** 校准清单：packageForFile 认识的全部前缀族下带 test script 的包目录（排序）。
 *  逐包校准与门测量共用「包自己的 test 入口」口径，无 test script 的目录天然不在列。 */
export function discoverTestPkgs(deps) {
  const families = ['packages', 'apps', 'extensions/taiji', 'extensions/universal', 'extensions/shared', 'resources/plugins']
  const out = []
  for (const fam of families) {
    for (const name of deps.readdir(fam)) {
      const pkg = `${fam}/${name}`
      if (deps.readJson(`${pkg}/package.json`)?.scripts?.test) out.push(pkg)
    }
  }
  return out.sort()
}

/**
 * 校准主流程（deps 注入）。未校准占位快照 = 全新生成或断点续测（已落盘包自动跳过）；
 * 已校准快照拒绝重跑（重校准 = 显式把 machineClass 置回 PENDING-CALIBRATION 并清 packages）。
 * 中间态逐包写盘且 machineClass 保持 PENDING（门恒 SKIP，不会拿半成品快照判定）。
 */
export function runCalibration(deps, args) {
  const lines = []
  const line = (text) => lines.push(`[test-growth-gate] ${text}`)

  const model = deps.sysctl('hw.model')
  if (!model || !model.trim()) {
    line('用法/环境错误：sysctl hw.model 读取失败，machineClass 无从登记。恢复：在 macOS 标定机上执行校准')
    return { exitCode: 2, lines }
  }

  const snapshot = deps.readJson(SNAPSHOT_REL)
  if (!snapshot || typeof snapshot !== 'object' || !snapshot._meta || typeof snapshot.packages !== 'object' || !snapshot.packages) {
    line(`用法/环境错误：快照 ${SNAPSHOT_REL} 缺失或结构不合法，校准无从续写。恢复：还原占位快照（machineClass=PENDING-CALIBRATION + packages:{}）后重跑`)
    return { exitCode: 2, lines }
  }
  if (snapshot._meta.machineClass !== 'PENDING-CALIBRATION') {
    line(`用法/环境错误：快照已校准（machineClass=${snapshot._meta.machineClass}，calibratedAt=${snapshot._meta.calibratedAt ?? '未知'}），校准不重跑防基线无声漂移。恢复：确需重校准，手工把 machineClass 置回 PENDING-CALIBRATION 并清空 packages`)
    return { exitCode: 2, lines }
  }
  if (snapshot._meta.rounds !== undefined && snapshot._meta.rounds !== args.rounds) {
    line(`用法/环境错误：续测轮数与已登记不一致（快照 ${snapshot._meta.rounds} 轮，本次 --rounds ${args.rounds}）——轮数不同的测量不可混合聚合。恢复：用原轮数续测，或清空快照重来`)
    return { exitCode: 2, lines }
  }

  let pkgs = discoverTestPkgs(deps)
  if (args.only) {
    const unknown = args.only.filter((p) => !pkgs.includes(p))
    if (unknown.length > 0) {
      line(`用法/环境错误：--only 含不在校准清单内的目录（${unknown.join(', ')}）——清单只收带 test script 的 workspace 包。恢复：核对包目录拼写（前缀族 packages/* apps/* extensions/{taiji,universal,shared}/* resources/plugins/*）`)
      return { exitCode: 2, lines }
    }
    pkgs = pkgs.filter((p) => args.only.includes(p))
  }

  // 安静窗前置：load1<15 且 load5<20（失真负载测出的基线会把噪声固化进快照）
  const rawAvg = deps.loadAvg?.()
  const load1 = load1FromLoadavg(rawAvg)
  const load5 = load5FromLoadavg(rawAvg)
  if (load1 === null || load5 === null || load1 >= CALIB_LOAD_BAND || load5 >= CALIB_LOAD5_MAX) {
    line(`status=FAIL 安静窗不满足（load1=${load1 ?? '未知'} / load5=${load5 ?? '未知'}，要求 1min<${CALIB_LOAD_BAND} 且 5min<${CALIB_LOAD5_MAX}）——基线必须安静窗测。恢复：负载降后重跑同命令（已落盘包自动跳过，不重测）`)
    return { exitCode: 1, lines }
  }

  // 收集集合改变器剥离（与门测量同口径：默认档）
  const childEnv = { ...deps.env }
  const polluted = COLLECTION_ENV_KEYS.filter((k) => childEnv[k])
  for (const k of polluted) delete childEnv[k]
  if (polluted.length > 0) line(`WARN 已从子进程 env 剥离 ${polluted.join(' / ')}（校准必须默认档口径）`)

  snapshot._meta.rounds = args.rounds
  snapshot._meta.calibrationInProgress = true
  snapshot._meta.noise = { suiteSecondsFloor: CALIB_SUITE_SECONDS_FLOOR, ...(snapshot._meta.noise ?? {}), perPkgSuiteSecondsRange: snapshot._meta.noise?.perPkgSuiteSecondsRange ?? {} }
  snapshot._meta.skipPkgs = snapshot._meta.skipPkgs ?? []

  const done = pkgs.filter((p) => snapshot.packages[p] || snapshot._meta.skipPkgs.includes(p))
  const todo = pkgs.filter((p) => !done.includes(p))
  if (done.length > 0) line(`续测：${done.length} 包已有基线跳过，本轮待测 ${todo.length} 包`)
  // 收尾只属于全量运行：--only 批测（断点续测驱动）跑完保持中间态，防止半量快照被当成
  // 完整校准启用（门会发现快照已校准而拒绝后续批次续测）
  if (todo.length === 0) {
    if (args.only) {
      deps.writeText(SNAPSHOT_REL, `${JSON.stringify(snapshot, null, 2)}\n`)
      line('status=PASS 本批次无可测包，保持校准中间态（machineClass 未写）；全量收尾：去掉 --only 重跑同命令')
      return { exitCode: 0, lines }
    }
    finalizeCalibration(deps, snapshot, model, line)
    return { exitCode: 0, lines }
  }
  line(`安静窗满足（load1=${load1} / load5=${load5}），开始逐包 ${args.rounds} 连测（包间串行）`)

  const writeIntermediate = () => deps.writeText(SNAPSHOT_REL, `${JSON.stringify(snapshot, null, 2)}\n`)
  for (const pkg of todo) {
    const mid1 = load1FromLoadavg(deps.loadAvg?.())
    if (mid1 !== null && mid1 > CALIB_LOAD_BAND) {
      writeIntermediate()
      line(`status=FAIL 测量中途负载升高（load1=${mid1} > ${CALIB_LOAD_BAND}）——已落盘包保留，未测包停止。恢复：负载降后重跑同命令自动续测`)
      return { exitCode: 1, lines }
    }
    const prebuild = PREBUILD_BY_PKG[pkg]
    if (prebuild) {
      line(`预构建 ${pkg}（pnpm --filter ${prebuild} build）：其门控 e2e 依赖 dist 产物，测前 build 一次保险`)
      const r = deps.exec('pnpm', ['--filter', prebuild, 'build'], '', childEnv)
      if (r.status !== 0) {
        writeIntermediate()
        line(`status=FAIL 预构建失败（exit ${r.status ?? '未知'}）：${pkg} 停止。恢复：单独跑 pnpm --filter ${prebuild} build 修复后重跑同命令`)
        return { exitCode: 1, lines }
      }
    }
    const roundResults = []
    let failViolations = null
    let failRound = 0
    for (let round = 1; round <= args.rounds && !failViolations; round++) {
      const r = measurePackage(deps, pkg, childEnv)
      if (r.kind === 'ok') roundResults.push(r.current)
      else if (r.kind === 'skip') roundResults.push(null) // 零收集轮
      else {
        failViolations = r.violations
        failRound = round
      }
    }
    if (failViolations) {
      writeIntermediate()
      line(`status=FAIL 包 ${pkg} 第 ${failRound} 轮测量失败——校准基线必须全绿，停止。已落盘包保留，修复后重跑同命令续测`)
      for (const v of failViolations) {
        line(`  - ${v.message}`)
        if (v.fix) line(`    ${v.fix}`)
      }
      return { exitCode: 1, lines }
    }
    if (roundResults.every((r) => r === null)) {
      if (!snapshot._meta.skipPkgs.includes(pkg)) snapshot._meta.skipPkgs.push(pkg)
      line(`包 ${pkg}：零收集（vitest No test files found）→ 登记 _meta.skipPkgs，不设基线（门运行时按零收集动态跳过）`)
    } else if (roundResults.some((r) => r === null)) {
      writeIntermediate()
      line(`status=FAIL 包 ${pkg} 零收集轮与有收集轮混合（收集集合不稳定）——测量异常，停止。恢复：核对该包 vitest include/门控标记后重跑同命令`)
      return { exitCode: 1, lines }
    } else {
      const agg = aggregateRounds(roundResults)
      snapshot.packages[pkg] = { files: agg.files, fileSeconds: agg.fileSeconds, suiteSeconds: agg.suiteSeconds, measuredAt: new Date(deps.nowMs()).toISOString() }
      snapshot._meta.noise.perPkgSuiteSecondsRange[pkg] = agg.suiteSecondsRange
      line(`包 ${pkg}：files=${agg.files}，suiteSeconds=${agg.suiteSeconds}s，${args.rounds} 轮极差 ${agg.suiteSecondsRange}s`)
    }
    writeIntermediate()
  }

  if (args.only) {
    line('status=PASS 本批次完成，保持校准中间态（machineClass 未写）；全量收尾：去掉 --only 重跑同命令')
    return { exitCode: 0, lines }
  }
  finalizeCalibration(deps, snapshot, model, line)
  return { exitCode: 0, lines }
}

/** 校准收尾：写入正式 _meta（machineClass / loadBand / calibratedAt / noise 汇总），
 *  摘除中间态标记。所有包已落盘（或 todo 为空的纯续测收尾）。 */
function finalizeCalibration(deps, snapshot, model, line) {
  snapshot._meta.note = '增长快照基线：由 node scripts/test-growth-gate.mjs --calibrate 在标定机安静窗逐包连测生成；schema 语义见 scripts/test-growth-gate.mjs 头注释。'
  snapshot._meta.machineClass = model.trim()
  snapshot._meta.loadBand = CALIB_LOAD_BAND
  snapshot._meta.calibratedAt = new Date(deps.nowMs()).toISOString().slice(0, 10)
  delete snapshot._meta.calibrationInProgress
  const ranges = Object.values(snapshot._meta.noise.perPkgSuiteSecondsRange)
  snapshot._meta.noise.observedMaxRange = ranges.length > 0 ? round3(Math.max(...ranges)) : 0
  deps.writeText(SNAPSHOT_REL, `${JSON.stringify(snapshot, null, 2)}\n`)
  const baselinePkgs = Object.keys(snapshot.packages)
  line(`校准完成：${baselinePkgs.length} 包基线（总 files=${baselinePkgs.reduce((s, p) => s + snapshot.packages[p].files, 0)}，总 suiteSeconds=${round3(baselinePkgs.reduce((s, p) => s + snapshot.packages[p].suiteSeconds, 0))}s），零收集 skip ${snapshot._meta.skipPkgs.length} 包，最大轮间极差 ${snapshot._meta.noise.observedMaxRange}s`)
  line(`快照已写入：${SNAPSHOT_REL}`)
  line('status=PASS 校准完成（后续门判定按此基线执行）')
}

/**
 * 门主流程（deps 注入，runGrowthGate 不直接触 IO/env/子进程）。返回 { exitCode, lines }，
 * lines 已带 [test-growth-gate] 前缀（CLI 逐行打印；quality-gates 接线取 stdout 尾部作 detail）。
 */
export function runGrowthGate(deps, args) {
  const lines = []
  const line = (text) => lines.push(`[test-growth-gate] ${text}`)

  // ── 环境前置（SKIP 分支：不判红，WARN 出声——防假红的必要代价）──────────
  const snapshot = deps.readJson(SNAPSHOT_REL)
  if (!snapshot || typeof snapshot !== 'object' || !snapshot._meta || typeof snapshot.packages !== 'object' || !snapshot.packages) {
    line(`status=SKIP 快照缺失或结构不合法（${SNAPSHOT_REL}）——门不判红。恢复：校准轮生成快照（machineClass/loadBand + 各包基线）`)
    return { exitCode: 0, lines }
  }
  if (snapshot._meta.machineClass === 'PENDING-CALIBRATION') {
    line('status=SKIP 快照未校准（machineClass=PENDING-CALIBRATION）——真实基线由校准轮登记后才启用判定')
    return { exitCode: 0, lines }
  }
  const model = deps.sysctl('hw.model')
  if (!model || model.trim() !== snapshot._meta.machineClass) {
    line(`status=SKIP 机器型号不一致（快照 ${snapshot._meta.machineClass}，本机 ${model || '未知'}）——增长判定只在标定机有效，其他机器（含 CI runner）不套用`)
    return { exitCode: 0, lines }
  }
  const loadBand = snapshot._meta.loadBand
  const load1 = load1FromLoadavg(deps.loadAvg?.())
  if (!Number.isFinite(loadBand)) {
    line('status=SKIP 快照未校准（_meta.loadBand 缺失）——负载带宽未登记，耗时不可比')
    return { exitCode: 0, lines }
  }
  if (load1 === null || load1 > loadBand) {
    line(`status=SKIP 1 分钟负载超出快照带宽（load1=${load1 ?? '未知'}，loadBand=${loadBand}）——负载失真会污染耗时判定，安静窗重跑`)
    return { exitCode: 0, lines }
  }

  // 收集集合改变器剥离：不 SKIP（剥离后即恢复默认档口径），但必须 WARN 出声
  const childEnv = { ...deps.env }
  const polluted = COLLECTION_ENV_KEYS.filter((k) => childEnv[k])
  for (const k of polluted) delete childEnv[k]
  if (polluted.length > 0) line(`WARN 已从子进程 env 剥离 ${polluted.join(' / ')}（会改变测试收集集合，快照比对必须默认档口径）`)

  // ── base 与选包 ──────────────────────────────────────────────────────
  let base = args.base
  if (!base) {
    for (const ref of ['github/main', 'main']) {
      try {
        const b = deps.git(['merge-base', ref, 'HEAD']).trim()
        if (b) { base = b; break }
      } catch {
        // ref 不可解析 → 试下一个
      }
    }
    if (!base) {
      line('用法/环境错误：--base 未传且 github/main / main 均不可解析，选包无从界定。恢复：node scripts/test-growth-gate.mjs --base <ref> 显式指定合并基点')
      return { exitCode: 2, lines }
    }
    line(`WARN base 缺省 = merge-base(github/main, HEAD)，选包可能覆盖整条 dev 线（dev-merge / PR 收尾应显式传 merge-base 口径）`)
  }
  let changedFiles
  try {
    changedFiles = deps.git(['diff', '--name-only', base]).split('\n').map((s) => s.trim()).filter(Boolean)
  } catch (e) {
    line(`用法/环境错误：git diff --name-only ${base} 失败（${String(e.message).split('\n')[0]}）。恢复：--base 传可解析的 ref`)
    return { exitCode: 2, lines }
  }
  const touchedPkgs = new Set()
  const sharedHits = []
  for (const f of changedFiles) {
    if (sharedInputHit(f)) sharedHits.push(f)
    const pkg = packageForFile(f)
    if (pkg) touchedPkgs.add(pkg)
  }
  if (sharedHits.length > 0) {
    for (const k of Object.keys(snapshot.packages)) touchedPkgs.add(k)
    line(`WARN 共享收集输入变更（${sharedHits.join(', ')}）→ 全包触发（保守策略：默认档收集集合可能全体漂移）`)
  }
  if (touchedPkgs.size === 0) {
    line(`status=PASS base=${base} 无触达包，增长门无事可查`)
    return { exitCode: 0, lines }
  }

  // ── 测量（每触达包一次运行，files 与 suiteSeconds 同源产出）───────────
  const measured = new Map()
  const failures = new Map()
  const skipPkgs = []
  for (const pkg of [...touchedPkgs].sort()) {
    const r = measurePackage(deps, pkg, childEnv)
    if (r.kind === 'ok') measured.set(pkg, r.current)
    else if (r.kind === 'skip') skipPkgs.push(pkg)
    else failures.set(pkg, r.violations)
  }
  if (skipPkgs.length > 0) line(`零收集包（登记 skip，不判失败）：${skipPkgs.join(', ')}`)

  // ── 判定 ─────────────────────────────────────────────────────────────
  const nowIso = new Date(deps.nowMs()).toISOString()
  const keySet = args.accept && args.reason ? new Set(args.acceptKeys ?? []) : new Set()
  let hasFail = false
  for (const pkg of [...touchedPkgs].sort()) {
    const violations = failures.get(pkg)
    if (violations) {
      hasFail = true
      line(`包 ${pkg}：测量失败`)
      for (const v of violations) {
        line(`  - ${v.message}`)
        if (v.fix) line(`    ${v.fix}`)
      }
      continue
    }
    if (!measured.has(pkg)) continue // 零收集 skip 包
    const current = measured.get(pkg)
    const judge = judgePackage(current, snapshot.packages[pkg], snapshot._meta.noise)
    const covered = keySet.has(pkg)
    let verdict = 'PASS'
    if (judge.violations.length > 0) verdict = covered ? 'FAIL→已裁决（accept 写入新基线）' : 'FAIL'
    if (judge.violations.length > 0 && !covered) hasFail = true
    line(`包 ${pkg}：${verdict}（files ${current.files}${snapshot.packages[pkg] ? `，快照 ${snapshot.packages[pkg].files}` : '，首见'}）`)
    for (const v of judge.violations) {
      line(`  - ${v.message}`)
      if (v.fix && !covered) line(`    ${v.fix}`)
    }
    for (const w of judge.warns) line(`  WARN ${w}`)
  }

  // ── 快照更新状态机 ───────────────────────────────────────────────────
  let dirty = false
  for (const pkg of [...touchedPkgs].sort()) {
    const current = measured.get(pkg)
    if (!current) continue // 测量失败 / 零收集：不写
    const baseline = snapshot.packages[pkg]
    if (!baseline) {
      snapshot.packages[pkg] = entryFromCurrent(current, nowIso) // 首见登记为基线（非放宽）
      dirty = true
    }
  }
  if (args.accept && !args.reason) {
    const raises = [...measured.keys()].filter((pkg) => snapshot.packages[pkg] && detectRaise(snapshot.packages[pkg], measured.get(pkg)))
    if (raises.length > 0) {
      for (const p of raises) line(`拒绝：${p} 当前测量高于快照（上调需留痕）`)
      line('status=FAIL 无 --reason 的 --accept 只允许收紧（写 min(snapshot, current)）；上调须 --accept --reason "<理由>" --accept-keys <pkg,...>')
      if (dirty) deps.writeText(SNAPSHOT_REL, `${JSON.stringify(snapshot, null, 2)}\n`)
      return { exitCode: 1, lines }
    }
    const tightened = []
    for (const [pkg, current] of measured) {
      if (snapshot.packages[pkg]) {
        snapshot.packages[pkg] = tightenEntry(snapshot.packages[pkg], current, nowIso)
        dirty = true
        tightened.push(pkg)
      }
    }
    line(`accept 已收紧（min 原则）：${tightened.join(', ') || '无可收紧条目'}`)
  } else if (args.accept && args.reason) {
    for (const [pkg, current] of measured) {
      if (!snapshot.packages[pkg]) continue // 首见基线已在上面登记
      snapshot.packages[pkg] = keySet.has(pkg) ? entryFromCurrent(current, nowIso) : tightenEntry(snapshot.packages[pkg], current, nowIso)
      dirty = true
    }
    if (keySet.size > 0) {
      snapshot._meta.updates = [...(snapshot._meta.updates ?? []), { date: nowIso.slice(0, 10), reason: args.reason, keys: [...keySet] }]
      dirty = true
      line(`已按 --accept-keys 上调/覆写：${[...keySet].join(', ')}（_meta.updates 已留痕）`)
    }
  }
  if (dirty) {
    deps.writeText(SNAPSHOT_REL, `${JSON.stringify(snapshot, null, 2)}\n`)
    line(`快照已更新：${SNAPSHOT_REL}`)
  }

  if (hasFail) {
    line(`status=FAIL base=${base} 触达 ${touchedPkgs.size} 包，存在超阈值/测量失败条目`)
    return { exitCode: 1, lines }
  }
  line(`status=PASS base=${base} 触达 ${touchedPkgs.size} 包（零收集 skip ${skipPkgs.length}），无超阈值增长`)
  return { exitCode: 0, lines }
}

/** 真实 deps（测试经参数注入 fake；本函数只在 CLI main 使用）。 */
function createGateDeps() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  // maxBuffer 64MB：runtime 默认档输出（rpc:stderr 刷屏 + 113 文件进度）超 Node 默认 1MB，
  // ENOBUFS 会杀掉子进程留下空 junit（2026-12-03 校准轮实测）；git diff --name-only 大分支同理
  const spawn = (cmd, args, opts = {}) => spawnSync(cmd, args, { cwd: root, encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024, ...opts })
  return {
    root,
    git: (args) => {
      const r = spawn('git', args, { stdio: ['ignore', 'pipe', 'pipe'] })
      if (r.status !== 0) throw new Error(String(r.stderr || r.stdout || 'git 失败').trim())
      return r.stdout
    },
    exec: (cmd, args, relCwd, env) => spawn(cmd, args, { cwd: join(root, relCwd), env }),
    readJson: (rel) => {
      try {
        return JSON.parse(readFileSync(join(root, rel), 'utf-8'))
      } catch {
        return null
      }
    },
    readText: (rel) => {
      try {
        return readFileSync(join(root, rel), 'utf-8')
      } catch {
        return null
      }
    },
    readdir: (rel) => {
      try {
        return readdirSync(join(root, rel), { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name)
      } catch {
        return []
      }
    },
    writeText: (rel, text) => writeFileSync(join(root, rel), text),
    rmFile: (rel) => rmSync(join(root, rel), { force: true }),
    mtimeMs: (rel) => {
      try {
        return statSync(join(root, rel)).mtimeMs
      } catch {
        return null
      }
    },
    nowMs: () => Date.now(),
    sysctl: (name) => {
      const r = spawn('sysctl', ['-n', name])
      return r.status === 0 ? (r.stdout ?? '').trim() : null
    },
    loadAvg: () => {
      // Linux 直读 /proc/loadavg；macOS 无 /proc，读失败回落 sysctl——不写显式平台
      // 分支（平台分歧门禁），两种格式的首个浮点数都是 load1，解析端无差别
      try {
        return readFileSync('/proc/loadavg', 'utf-8')
      } catch {
        const r = spawn('sysctl', ['-n', 'vm.loadavg'])
        return r.status === 0 ? (r.stdout ?? '') : null
      }
    },
    env: process.env,
  }
}

export function main(argv) {
  let args
  try {
    args = parseArgs(argv)
  } catch (e) {
    console.error(`[test-growth-gate] ${e.message}`)
    process.exit(e.exitCode ?? 2)
  }
  const { exitCode, lines } = args.calibrate ? runCalibration(createGateDeps(), args) : runGrowthGate(createGateDeps(), args)
  for (const l of lines) console.log(l)
  process.exit(exitCode)
}

// 被 import 时不执行（vitest 消费导出函数）；直接 node 执行时进 main
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2))
}
