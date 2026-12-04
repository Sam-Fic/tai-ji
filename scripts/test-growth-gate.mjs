#!/usr/bin/env node
/**
 * test-growth-gate.mjs —— 测试耗时增长快照门（L4'，快照 schema v2）。
 *
 * 判什么：三点 diff（merge-base(base, HEAD)..HEAD）触达包 ∪ 工作区依赖反向闭包包的
 * 「默认档测试文件数（files）+ 每文件套件时间（fileSeconds median）+ 包级聚合正向
 * delta + 运行墙钟（wallSeconds，含 pnpm 包装开销，捕捉 junit 看不见的装载时间）+
 * 新文件时间和」相对已提交快照的增长。补既有防线不覆盖的增量劣化：缓漂、同文件
 * 用例膨胀、分散小加量、装载时间劣化、改名/新增膨胀。
 *
 * 阈值体系（自身噪声倍数，基 = 校准轮中位数与极差）：
 *   files 增长 > +1 硬红（恰 +1 → WARN 提示并簇）
 *   fileSeconds[f]：delta > max(0.05s, 3×range_f, 25%×median_f)
 *   包级聚合：正向 fileSeconds delta 之和 > max(2s, 2×suiteRange, 10%×suiteSeconds)
 *   wallSeconds 棘轮：delta > max(0.5s, 2×wallRange, 15%×wallMedian)
 *   新文件时间和（当前有、快照无）：> max(2s, 10%×suiteSeconds)
 *
 * 快照 schema（v2，单一事实源 = scripts/test-growth-snapshot.json，随校准轮更新入库）：
 *   _meta.schemaVersion           2；门运行时遇非 2 → 整体 SKIP（待重校准）
 *   _meta.machineClass            标定机型号（sysctl hw.model 原值）；"PENDING-CALIBRATION"
 *                                 = 未校准占位，门恒 SKIP
 *   _meta.loadBand                1 分钟负载上限（load1 超带 → SKIP，防负载失真污染耗时判定）
 *   _meta.calibratedAt / rounds   校准日期（ISO 日期）与每包连测轮数
 *   _meta.skipPkgs[]              校准时零收集的包（无基线条目；门运行时出现非零收集 → needs-human）
 *   _meta.updates[]               上调留痕 { date, reason, keys }；keys 含 '*' = 全量重校准
 *                                 放行（--check-snapshot 的豁免标记）
 *   packages[<pkgDir>]            { files,
 *                                   fileSeconds: {<测试文件>: {median, range}},
 *                                   suiteSeconds, suiteRange,
 *                                   wallSeconds: {median, range}, measuredAt }
 *
 * 用法：
 *   node scripts/test-growth-gate.mjs [--base <ref>]
 *   node scripts/test-growth-gate.mjs --calibrate [--rounds <n>] [--only <pkg,...>]
 *   node scripts/test-growth-gate.mjs --check-snapshot --base <ref>
 *
 * --accept（上调放宽）语义：必须与 --reason（裁决理由）和 --accept-keys（指定包）组合，
 * 由用户裁决后人工执行（形态见 AGENTS.md 测试节）；效果 = 把指定包条目覆写为本次测量
 * （range 字段置 0，阈值回落地板口径）并追加 _meta.updates 留痕。常规运行（无 accept）
 * 不写快照；首见包 / 零收集转非零判 FAIL 并输出一行 `needs-human: <原因>`（跨仓 workflow
 * 据此短路 fixer），不自动登记基线。
 *
 * --calibrate（校准轮，生成/续测基线快照；与 --base / --accept 族 / --check-snapshot 互斥）：
 *   清单 = 全部带 test script 的 workspace 包（前缀族与 packageForFile 同源）；逐包 N 连测
 *   （默认 10，同包背靠背、包间串行），任一包任一轮 FAIL 即停（基线必须全绿）。每包
 *   files / suiteSeconds / wallSeconds 取轮间中位数，fileSeconds 每文件取轮间中位数，
 *   极差落条目内（suiteRange / 各 *Range）。零收集 = vitest exit 0 且无 junit；exit≠0
 *   一律 FAIL（输出字样不作豁免）。安静窗（load1<15 且 load5<20）不满足或测量中途
 *   load1>15 → 停止；已完成包逐包落盘（machineClass 保持 PENDING 占位，门不误启用），
 *   重跑同命令自动续测。已校准快照拒绝重跑（重校准 = 手工把 machineClass 置回
 *   PENDING-CALIBRATION 并清空 packages）。--only 批测永不收尾（防半量快照启用判定）。
 *
 * --check-snapshot（快照一致性校验；与 --calibrate / --accept 族互斥，--base 必传）：
 *   对比 <base>:scripts/test-growth-snapshot.json 与工作区快照：两侧都存在的包键内任何
 *   数值上调，必须有覆盖该包键的 _meta.updates 条目（keys 含该包目录或 '*'），否则
 *   exit 1。新键 / 删除键不比较。供 CI 与本地门前置调用。
 *
 * 退出码：0 = PASS 或 SKIP（SKIP 必 WARN 出声）；1 = FAIL / 快照一致性违反；2 = 用法/环境错误。
 * 输出末行固定 `[test-growth-gate] status=PASS|SKIP|FAIL`（quality-gates 接线据此区分 PASS
 * 与 SKIP）；--calibrate / --check-snapshot 复用同一语义（完成 → PASS；停止/违反 → FAIL +
 * 恢复动作）。
 *
 * 行为要点：
 * - 环境前置：快照缺失 / 未校准 / schema 非 v2、machineClass 不一致、负载超带 → SKIP +
 *   WARN（不判红，防跨机器/失真环境假红）；TAIJI_TEST_INTEGRATION / TAIJI_TEST_DOMAIN
 *   非空 → 从子进程 env 剥离并 WARN（两者会改变测试收集集合，默认档口径必须干净），不 SKIP。
 * - 门内不输出任何可复制的 --accept 命令形态（FAIL 修复建议、参数报错、结果消息均只给
 *   语义与恢复方向）——防自动化 agent 从输出自抄放宽命令自绿；确需放宽由用户裁决后人工执行。
 */
import { spawnSync } from 'node:child_process'
import { readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const SNAPSHOT_REL = 'scripts/test-growth-snapshot.json'

// ── 校准轮常量 ───────────────────────────────────────────────────────────
// 安静窗口径：1 分钟负载 <15 且 5 分钟 <20；15 同时写进 _meta.loadBand
// 作为门运行时的全局口径（本机安静线 1min<15）。测量中途护栏复用 15。
const CALIB_LOAD_BAND = 15
const CALIB_LOAD5_MAX = 20
// 校准轮的预构建：pi-subagent-cli 的门控 e2e 依赖 dist/main.js，默认档是否触达不影响，
// 测前 build 一次保险（key = 包目录，value = pnpm --filter 的包名）。
const PREBUILD_BY_PKG = { 'packages/pi-subagent-cli': '@zhushanwen/pi-subagent-cli' }

// 共享收集输入：任一变更会漂移全部包的默认档收集集合 → 全包触发（保守，WARN 说明）。
// test-guard/ 是仓库根目录段（工厂 + fs 池登记表 + 门控资产），其余是仓库根精确文件。
const SHARED_INPUT_FILES = [
  'docs/testing/domain-map.json',
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'tsconfig.base.json',
  'vitest.config.ts',
]
const SHARED_INPUT_PREFIXES = ['test-guard/']

// 会改变 vitest 收集集合的 env（TAIJI_TEST_INTEGRATION：门控池真跑；TAIJI_TEST_DOMAIN：域触发）。
// runtime 默认 121 文件、门开 295 文件——不剥离则测的不是默认档，快照比对失真。
const COLLECTION_ENV_KEYS = ['TAIJI_TEST_INTEGRATION', 'TAIJI_TEST_DOMAIN']

// quality-gates 接线消费：从门输出区分 PASS 与 SKIP（exit 0 的两种语义）
export const STATUS_RE = /^\[test-growth-gate\] status=(PASS|SKIP|FAIL)/m
// needs-human 标记：首见包 / 零收集转非零等需人工裁决类 FAIL；跨仓 workflow 据此短路 fixer
export const NEEDS_HUMAN_RE = /^\[test-growth-gate\] needs-human: /m

// 放宽指引统一措辞：只给语义与去向，不给可复制命令（防自动化 agent 自抄自放宽）
const RELAX_HINT = '确需放宽：由用户裁决后人工执行 accept（形态见 AGENTS.md 测试节）'

function usageError(msg) {
  const err = new Error(`用法错误：${msg}`)
  err.exitCode = 2
  return err
}

/** 旗标取值校验：非空才放行（取值推进仍由 scanFlags 的 `argv[++i]` 承担）。 */
function requireFlagValue(v, errMsg) {
  if (!v) throw usageError(errMsg)
  return v
}

/** 逐旗标扫描（只填 out 与「只见过的旗标」状态，不做模式互斥校验）。 */
function scanFlags(argv, out, state) {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--base') {
      out.base = requireFlagValue(argv[++i], '--base 需要一个 ref 参数')
    } else if (a === '--accept') {
      out.accept = true
    } else if (a === '--reason') {
      out.reason = requireFlagValue(argv[++i], '--reason 需要一段理由文本（上调留痕 _meta.updates 用）')
    } else if (a === '--accept-keys') {
      out.acceptKeys = requireFlagValue(argv[++i], '--accept-keys 需要包目录列表（逗号分隔，如 packages/runtime）')
    } else if (a === '--calibrate') {
      out.calibrate = true
    } else if (a === '--check-snapshot') {
      out.checkSnapshot = true
    } else if (a === '--rounds') {
      state.sawRounds = true
      const n = Number(argv[++i])
      if (!argv[i] || !Number.isInteger(n) || n < 1) throw usageError('--rounds 需要一个 ≥1 的整数（每包连测轮数）')
      out.rounds = n
    } else if (a === '--only') {
      state.sawOnly = true
      out.only = requireFlagValue(argv[++i], '--only 需要包目录列表（逗号分隔，如 packages/runtime）——校准批次缩小用')
    } else {
      throw usageError(`未知参数：${a}。用法：node scripts/test-growth-gate.mjs [--base <ref>] | --calibrate [--rounds <n>] [--only <pkg,...>] | --check-snapshot --base <ref>`)
    }
  }
}

/** 模式互斥校验：calibrate / check-snapshot / 默认门判定三档各自排斥的旗标组合。 */
function validateModeFlags(out, state) {
  if (out.calibrate) {
    for (const [flag, set] of [['--base', out.base], ['--accept', out.accept], ['--reason', out.reason], ['--accept-keys', out.acceptKeys], ['--check-snapshot', out.checkSnapshot]]) {
      if (set) throw usageError(`--calibrate 与 ${flag} 互斥（校准生成基线，不与门判定/accept/一致性检查混用）`)
    }
  } else if (out.checkSnapshot) {
    if (!out.base) throw usageError('--check-snapshot 需与 --base <ref> 同用（快照一致性对比基点）')
    for (const [flag, set] of [['--accept', out.accept], ['--reason', out.reason], ['--accept-keys', out.acceptKeys]]) {
      if (set) throw usageError(`--check-snapshot 与 ${flag} 互斥（一致性检查只读，不写快照）`)
    }
  } else {
    if (state.sawRounds) throw usageError('--rounds 需与 --calibrate 同用')
    if (state.sawOnly) throw usageError('--only 需与 --calibrate 同用（门判定按 diff 选包，不接受手工清单）')
  }
}

/** accept 三件套校验：--accept 必须带齐 --reason 与 --accept-keys，反之单项不可单独出现。 */
function validateAcceptFlags(out) {
  if (out.accept && (!out.reason || !out.acceptKeys)) {
    throw usageError('--accept 必须同时给出 --reason（裁决理由留痕）与 --accept-keys（指定包）——放宽只接受留痕的人工裁决')
  }
  if (out.reason && !out.accept) throw usageError('--reason 需与 --accept 同用')
  if (out.acceptKeys && !out.accept) throw usageError('--accept-keys 需与 --accept 同用')
}

export function parseArgs(argv) {
  const out = { base: null, accept: false, reason: null, acceptKeys: null, calibrate: false, checkSnapshot: false, rounds: 10, only: null }
  const state = { sawRounds: false, sawOnly: false }
  scanFlags(argv, out, state)
  out.acceptKeys = out.acceptKeys ? out.acceptKeys.split(',').map((s) => s.trim()).filter(Boolean) : null
  out.only = out.only ? out.only.split(',').map((s) => s.trim()).filter(Boolean) : null
  validateModeFlags(out, state)
  validateAcceptFlags(out)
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

/** junit XML → { files, fileSeconds, suiteSeconds }；零 <testsuite> 元素 = null（零收集轮的
 *  空表单——junit reporter 经 taijiTestConfig DEFAULTS 统一注入后空收集也落盘 tests="0"，
 *  由调用方按零收集 skip 判读）。零依赖正则解析，不引新依赖。 */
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

/** load5 = loadavg 原文第二个小数（darwin "{ a b c }" / linux "a b c ..."同构）。 */
export function load5FromLoadavg(raw) {
  const m = String(raw ?? '').match(/([0-9]+\.[0-9]+).*?([0-9]+\.[0-9]+)/)
  return m ? Number(m[2]) : null
}

/** 偶数个取中间两值均值（轮数奇偶都可用）。 */
export function median(nums) {
  const s = [...nums].sort((a, b) => a - b)
  const mid = Math.floor(s.length / 2)
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2
}

export function round3(n) {
  return Math.round(n * 1000) / 1000
}

/** 工作区包清单：前缀族（packageForFile 同源）下有 package.json 的目录，读出 name /
 *  deps/devDeps / 是否带 test script。反向闭包选包与校准清单共用这一份数据。 */
export function collectWorkspacePkgs(deps) {
  const families = ['packages', 'apps', 'extensions/taiji', 'extensions/universal', 'extensions/shared', 'resources/plugins']
  const out = []
  for (const fam of families) {
    for (const name of deps.readdir(fam)) {
      const dir = `${fam}/${name}`
      const manifest = deps.readJson(`${dir}/package.json`)
      if (!manifest) continue
      out.push({
        dir,
        name: typeof manifest.name === 'string' ? manifest.name : null,
        deps: [...Object.keys(manifest.dependencies ?? {}), ...Object.keys(manifest.devDependencies ?? {})],
        hasTest: Boolean(manifest.scripts?.test),
      })
    }
  }
  return out.sort((a, b) => (a.dir < b.dir ? -1 : 1))
}

/** 校准清单：带 test script 的 workspace 包目录（排序）。逐包校准与门测量共用
 *  「包自己的 test 入口」口径，无 test script 的目录天然不在列。 */
export function discoverTestPkgs(deps) {
  return collectWorkspacePkgs(deps).filter((p) => p.hasTest).map((p) => p.dir)
}

/** 依赖反向闭包：从触达包出发，沿「谁依赖它」的边收集全部传递消费包。
 *  反向图 = 各包 deps/devDeps 中引用的 workspace 包名（name → 目录）。
 *  cycles / 自依赖由 visited 集合兜底。 */
export function expandReverseClosure(touchedDirs, pkgs) {
  const nameToDir = new Map(pkgs.filter((p) => p.name).map((p) => [p.name, p.dir]))
  const consumers = new Map()
  for (const p of pkgs) {
    for (const depName of p.deps) {
      const target = nameToDir.get(depName)
      if (!target || target === p.dir) continue
      if (!consumers.has(target)) consumers.set(target, new Set())
      consumers.get(target).add(p.dir)
    }
  }
  const seen = new Set(touchedDirs)
  const queue = [...touchedDirs]
  while (queue.length > 0) {
    const cur = queue.pop()
    for (const c of consumers.get(cur) ?? []) {
      if (!seen.has(c)) {
        seen.add(c)
        queue.push(c)
      }
    }
  }
  return seen
}

const curMedianOf = (v) => (typeof v === 'number' ? v : (v?.median ?? 0))

/** files 计数红线（> +1 违规，恰 +1 WARN 提示并簇）。 */
function judgeFileCount(current, baseline, violations, warns) {
  const fileDelta = current.files - baseline.files
  if (fileDelta > 1) {
    violations.push({
      message: `files ${baseline.files} → ${current.files}（+${fileDelta}，超 +1 阈值）`,
      fix: `恢复动作：并簇测试文件 / 缩减新增文件数；${RELAX_HINT}`,
    })
  } else if (fileDelta === 1) {
    warns.push(`files +1（${baseline.files} → ${current.files}）：未超阈值，建议后续新增并入既有文件`)
  }
}

/** 每文件红线 + 包级聚合（正向 delta 求和，抓分散小加量）。 */
function judgeFileSeconds(current, baseline, violations) {
  const offenders = []
  let positiveSum = 0
  for (const [name, cur] of Object.entries(current.fileSeconds ?? {})) {
    const base = baseline.fileSeconds?.[name]
    if (!base) continue
    const curMedian = curMedianOf(cur)
    const delta = curMedian - base.median
    if (delta > 0) positiveSum += delta
    const threshold = Math.max(0.05, 3 * (base.range ?? 0), 0.25 * base.median)
    if (delta > threshold) {
      offenders.push(`  ${name}：${base.median.toFixed(2)}s → ${curMedian.toFixed(2)}s（delta +${delta.toFixed(2)}s > 阈值 ${threshold.toFixed(2)}s，基线 median ${base.median}s / range ${base.range ?? 0}s）`)
    }
  }
  if (offenders.length > 0) {
    violations.push({
      message: `同文件套件耗时超阈（同文件用例膨胀检测）：\n${offenders.join('\n')}`,
      fix: `恢复动作：缩减该文件新增用例规模 / 并簇到既有同 SUT 文件；${RELAX_HINT}`,
    })
  }
  const aggThreshold = Math.max(2, 2 * (baseline.suiteRange ?? 0), 0.10 * baseline.suiteSeconds)
  if (positiveSum > aggThreshold) {
    violations.push({
      message: `包级聚合：正向 fileSeconds delta 之和 +${positiveSum.toFixed(2)}s > 阈值 ${aggThreshold.toFixed(2)}s（分散小加量检测，单文件可均在阈内）`,
      fix: `恢复动作：并簇/缩减新增用例，避免多处小加量叠加；${RELAX_HINT}`,
    })
  }
}

/** 墙钟棘轮：junit 时间不含模块装载，墙钟（含 pnpm 包装开销）是装载时间劣化的出口。 */
function judgeWallRatchet(current, baseline, violations) {
  const bw = baseline.wallSeconds
  const cw = current.wallSeconds
  if (!bw || typeof cw !== 'number') return
  const wallDelta = cw - bw.median
  const wallThreshold = Math.max(0.5, 2 * (bw.range ?? 0), 0.15 * bw.median)
  if (wallDelta > wallThreshold) {
    violations.push({
      message: `wallSeconds 棘轮：${bw.median.toFixed(2)}s → ${cw.toFixed(2)}s（delta +${wallDelta.toFixed(2)}s > 阈值 ${wallThreshold.toFixed(2)}s）——墙钟含包装开销，junit 时间看不见的装载/启动劣化出口`,
      fix: `恢复动作：排查顶层 import 副作用与装载路径（懒加载 / 拆测试文件）；${RELAX_HINT}`,
    })
  }
}

/** 新文件时间和（当前有、快照无）：抓改名/新增膨胀通道。 */
function judgeNewFiles(current, baseline, violations) {
  let newSum = 0
  for (const [name, cur] of Object.entries(current.fileSeconds ?? {})) {
    if (baseline.fileSeconds?.[name] === undefined) newSum += curMedianOf(cur)
  }
  const newThreshold = Math.max(2, 0.10 * baseline.suiteSeconds)
  if (newSum > newThreshold) {
    violations.push({
      message: `新文件时间和 +${newSum.toFixed(2)}s > 阈值 ${newThreshold.toFixed(2)}s（快照无记录文件的时间合计——改名/新增膨胀通道）`,
      fix: `恢复动作：新文件并入既有测试文件，或走人工裁决登记新基线；${RELAX_HINT}`,
    })
  }
}

/** 单包判定（快照 v2 条目 vs 本次测量）。返回 { status, violations, warns }。
 *  阈值全部派生自基线自身的中位数/极差（自身噪声倍数），只比较两侧同名文件；
 *  current 独有文件进「新文件时间和」与 files 计数。无基线的首见包由门主流程
 *  判 needs-human，不进本函数。 */
export function judgePackage(current, baseline) {
  const violations = []
  const warns = []
  judgeFileCount(current, baseline, violations, warns)
  judgeFileSeconds(current, baseline, violations)
  judgeWallRatchet(current, baseline, violations)
  judgeNewFiles(current, baseline, violations)
  return { status: violations.length > 0 ? 'FAIL' : 'PASS', violations, warns }
}

/** accept 覆写条目：单次测量无极差信息，range 字段置 0（阈值回落地板口径——收紧方向）。 */
function entryFromCurrent(current, measuredAt) {
  const fileSeconds = {}
  for (const [name, secs] of Object.entries(current.fileSeconds ?? {})) {
    fileSeconds[name] = { median: round3(secs), range: 0 }
  }
  return {
    files: current.files,
    fileSeconds,
    suiteSeconds: round3(current.suiteSeconds),
    suiteRange: 0,
    wallSeconds: { median: round3(current.wallSeconds ?? 0), range: 0 },
    measuredAt,
  }
}

/** 单包测量：删 junit → 记起点 → 跑包自己的 test 入口（墙钟由门自测）→ 校验新鲜 → 解析。
 *  零收集正向判定 = exit 0 且无 junit，或 junit 落盘但零 <testsuite>（taijiTestConfig
 *  DEFAULTS 统一注入 junit reporter 后，空收集轮也会落盘 tests="0" 的空表单——全集成门控
 *  包的默认档合法终态，口径与各包 vitest config「默认档零收集是合法终态」注释一致）→ skip；
 *  exit≠0（无论输出字样）→ FAIL。
 *  返回 { kind:'ok', current } | { kind:'skip' } | { kind:'noscript' } | { kind:'fail', violations }。 */
function measurePackage(deps, pkg, childEnv) {
  const pkgJson = deps.readJson(`${pkg}/package.json`)
  if (!pkgJson || !pkgJson.scripts?.test) return { kind: 'noscript' }
  const junitRel = junitRelPathForPkg(pkg)
  deps.rmFile(junitRel)
  const startMs = deps.nowMs()
  const r = deps.exec('pnpm', ['--filter', `./${pkg}`, 'run', 'test'], '', childEnv)
  const endMs = deps.nowMs()
  if (r.error) {
    return {
      kind: 'fail',
      violations: [{
        message: `pnpm 执行异常（${r.error.message}）：${pkg} 未能测量（status=${r.status ?? '无'}）。常见根因：spawnSync 输出管道溢出（ENOBUFS，测试输出超 maxBuffer）或 pnpm 不在 PATH。恢复：前者核对该包 stderr 刷屏源，后者确保 node 版本管理器环境已加载`,
      }],
    }
  }
  if (r.status !== 0) {
    const tail = outTail(r)
    return {
      kind: 'fail',
      violations: [{
        message: `包测试运行失败（exit ${r.status}）——红灯轮不构成有效耗时证据（零收集的正向判定 = exit 0 且无 testsuite；exit≠0 一律按失败处理，输出字样不作豁免）。输出尾部：\n    ${tail}`,
        fix: `恢复：单独跑 pnpm --filter ./${pkg} run test 修至全绿后重跑本门`,
      }],
    }
  }
  return judgeFreshJunit(deps, pkg, junitRel, startMs, endMs)
}

/** 新鲜 junit 判读（exit 0 之后）：缺失 / 零 testsuite = 零收集 skip；早于起点 = 污染 FAIL；
 *  有 testsuite = 有效测量。 */
function judgeFreshJunit(deps, pkg, junitRel, startMs, endMs) {
  const mtime = deps.mtimeMs(junitRel)
  if (mtime === null) return { kind: 'skip' } // exit 0 且无 junit = 零收集（passWithNoTests 口径）
  if (mtime < startMs) {
    return {
      kind: 'fail',
      violations: [{
        message: `junit ${junitRel} 早于本轮起点（mtime=${mtime} < 起点 ${startMs}）——测量被污染（子集运行 / 旧 junit 未清理）。` +
          '恢复：单独跑 pnpm --filter ./' + pkg + ' run test 产出完整 junit 后重跑本门',
      }],
    }
  }
  const xml = deps.readText(junitRel)
  const parsed = xml === null ? null : parseJunitXml(xml)
  if (!parsed) return { kind: 'skip' } // exit 0 + 空表单 = 零收集（junit reporter 自动注入的空收集落盘形态）
  return {
    kind: 'ok',
    current: {
      ...parsed,
      wallSeconds: Math.max(0, (endMs - startMs) / 1000),
      measuredAt: new Date(deps.nowMs()).toISOString(),
    },
  }
}

function outTail(r) {
  return ((r.stdout || '') + (r.stderr || '')).trim().split('\n').slice(-8).join('\n    ')
}

/**
 * N 轮测量聚合（校准快照条目，schema v2）。files / suiteSeconds / wallSeconds = 轮间中位数；
 * fileSeconds 只收「全部轮次都出现」的文件（单轮时有时无 = 收集不稳定，不入表），每文件取
 * 轮间中位数；各极差（suiteRange / fileSeconds[].range / wallSeconds.range）落条目内，
 * 直接充当判定阈值的噪声基。
 */
export function aggregateRounds(rounds) {
  const commonNames = Object.keys(rounds[0].fileSeconds).filter((name) => rounds.every((r) => r.fileSeconds[name] !== undefined))
  const fileSeconds = {}
  for (const name of commonNames) {
    const vals = rounds.map((r) => r.fileSeconds[name])
    fileSeconds[name] = { median: round3(median(vals)), range: round3(Math.max(...vals) - Math.min(...vals)) }
  }
  const secs = rounds.map((r) => r.suiteSeconds)
  const walls = rounds.map((r) => r.wallSeconds ?? 0)
  return {
    files: median(rounds.map((r) => r.files)),
    fileSeconds,
    suiteSeconds: round3(median(secs)),
    suiteRange: round3(Math.max(...secs) - Math.min(...secs)),
    wallSeconds: { median: round3(median(walls)), range: round3(Math.max(...walls) - Math.min(...walls)) },
  }
}

/** 校准前置校验：hw.model 可读 + 快照存在且为未校准占位 + 续测轮数一致。
 *  返回 { snapshot, model } 或 { error: <exitCode> }。 */
function calibrationPrecheck(deps, args, line) {
  const model = deps.sysctl('hw.model')
  if (!model || !model.trim()) {
    line('用法/环境错误：sysctl hw.model 读取失败，machineClass 无从登记。恢复：在 macOS 标定机上执行校准')
    return { error: 2 }
  }
  const snapshot = deps.readJson(SNAPSHOT_REL)
  if (!snapshot || typeof snapshot !== 'object' || !snapshot._meta || typeof snapshot.packages !== 'object' || !snapshot.packages) {
    line(`用法/环境错误：快照 ${SNAPSHOT_REL} 缺失或结构不合法，校准无从续写。恢复：还原占位快照（machineClass=PENDING-CALIBRATION + packages:{}）后重跑`)
    return { error: 2 }
  }
  if (snapshot._meta.machineClass !== 'PENDING-CALIBRATION') {
    line(`用法/环境错误：快照已校准（machineClass=${snapshot._meta.machineClass}，calibratedAt=${snapshot._meta.calibratedAt ?? '未知'}），校准不重跑防基线无声漂移。恢复：确需重校准，手工把 machineClass 置回 PENDING-CALIBRATION 并清空 packages`)
    return { error: 2 }
  }
  if (snapshot._meta.rounds !== undefined && snapshot._meta.rounds !== args.rounds) {
    line(`用法/环境错误：续测轮数与已登记不一致（快照 ${snapshot._meta.rounds} 轮，本次 --rounds ${args.rounds}）——轮数不同的测量不可混合聚合。恢复：用原轮数续测，或清空快照重来`)
    return { error: 2 }
  }
  return { snapshot, model }
}

/** 校准包清单：带 test script 的 workspace 包，--only 时收窄（未知目录 exit 2）。 */
function resolveCalibrationPkgs(deps, args, line) {
  let pkgs = discoverTestPkgs(deps)
  if (args.only) {
    const unknown = args.only.filter((p) => !pkgs.includes(p))
    if (unknown.length > 0) {
      line(`用法/环境错误：--only 含不在校准清单内的目录（${unknown.join(', ')}）——清单只收带 test script 的 workspace 包。恢复：核对包目录拼写（前缀族 packages/* apps/* extensions/{taiji,universal,shared}/* resources/plugins/*）`)
      return { error: 2 }
    }
    pkgs = pkgs.filter((p) => args.only.includes(p))
  }
  return { pkgs }
}

/** 安静窗判读：load1<15 且 load5<20（失真负载测出的基线会把噪声固化进快照）。 */
function quietWindowLoad(deps) {
  const rawAvg = deps.loadAvg?.()
  return { load1: load1FromLoadavg(rawAvg), load5: load5FromLoadavg(rawAvg) }
}

/** 校准侧收集集合改变器剥离（与门测量同口径：默认档；WARN 措辞按校准语境）。 */
function stripCalibrationEnv(deps, line) {
  const childEnv = { ...deps.env }
  const polluted = COLLECTION_ENV_KEYS.filter((k) => childEnv[k])
  for (const k of polluted) delete childEnv[k]
  if (polluted.length > 0) line(`WARN 已从子进程 env 剥离 ${polluted.join(' / ')}（校准必须默认档口径）`)
  return childEnv
}

/** 单包校准（预构建 + N 连测 + 分类落盘）。返回
 *  { outcome:'ok' } | { outcome:'stop', exitCode }（stop 的明细行已由本函数经 line 披露；
 *  中间态落盘由调用方统一承担）。 */
function calibratePackage(deps, pkg, args, snapshot, childEnv, line) {
  const writeIntermediate = () => deps.writeText(SNAPSHOT_REL, `${JSON.stringify(snapshot, null, 2)}\n`)
  const mid1 = load1FromLoadavg(deps.loadAvg?.())
  if (mid1 !== null && mid1 > CALIB_LOAD_BAND) {
    writeIntermediate()
    line(`status=FAIL 测量中途负载升高（load1=${mid1} > ${CALIB_LOAD_BAND}）——已落盘包保留，未测包停止。恢复：负载降后重跑同命令自动续测`)
    return { outcome: 'stop', exitCode: 1 }
  }
  const prebuild = PREBUILD_BY_PKG[pkg]
  if (prebuild) {
    line(`预构建 ${pkg}（pnpm --filter ${prebuild} build）：其门控 e2e 依赖 dist 产物，测前 build 一次保险`)
    const r = deps.exec('pnpm', ['--filter', prebuild, 'build'], '', childEnv)
    if (r.status !== 0) {
      writeIntermediate()
      line(`status=FAIL 预构建失败（exit ${r.status ?? '未知'}）：${pkg} 停止。恢复：单独跑 pnpm --filter ${prebuild} build 修复后重跑同命令`)
      return { outcome: 'stop', exitCode: 1 }
    }
  }
  const rounds = runCalibrationRounds(deps, pkg, args, childEnv)
  if (rounds.failViolations) {
    writeIntermediate()
    line(`status=FAIL 包 ${pkg} 第 ${rounds.failRound} 轮测量失败——校准基线必须全绿，停止。已落盘包保留，修复后重跑同命令续测`)
    for (const v of rounds.failViolations) {
      line(`  - ${v.message}`)
      if (v.fix) line(`    ${v.fix}`)
    }
    return { outcome: 'stop', exitCode: 1 }
  }
  const results = rounds.results
  if (results.every((r) => r === null)) {
    if (!snapshot._meta.skipPkgs.includes(pkg)) snapshot._meta.skipPkgs.push(pkg)
    line(`包 ${pkg}：零收集（exit 0 且无 junit）→ 登记 _meta.skipPkgs，不设基线（门运行时按零收集动态跳过）`)
  } else if (results.some((r) => r === null)) {
    writeIntermediate()
    line(`status=FAIL 包 ${pkg} 零收集轮与有收集轮混合（收集集合不稳定）——测量异常，停止。恢复：核对该包 vitest include/门控标记后重跑同命令`)
    return { outcome: 'stop', exitCode: 1 }
  } else {
    const agg = aggregateRounds(results)
    snapshot.packages[pkg] = { ...agg, measuredAt: new Date(deps.nowMs()).toISOString() }
    line(`包 ${pkg}：files=${agg.files}，suiteSeconds=${agg.suiteSeconds}s（极差 ${agg.suiteRange}s），wallSeconds=${agg.wallSeconds.median}s（极差 ${agg.wallSeconds.range}s）`)
  }
  writeIntermediate()
  return { outcome: 'ok' }
}

/** 单包 N 连测（轮间遇失败即停）。返回 { results, failViolations, failRound }。 */
function runCalibrationRounds(deps, pkg, args, childEnv) {
  const results = []
  let failViolations = null
  let failRound = 0
  for (let round = 1; round <= args.rounds && !failViolations; round++) {
    const r = measurePackage(deps, pkg, childEnv)
    if (r.kind === 'ok') results.push(r.current)
    else if (r.kind === 'skip') results.push(null) // 零收集轮
    else {
      failViolations = r.violations
      failRound = round
    }
  }
  return { results, failViolations, failRound }
}

/** 安静窗判读：load1<15 且 load5<20 不满足 = FAIL 行 + exit 1（基线必须安静窗测）。 */
function ensureQuietWindow(deps, line) {
  const { load1, load5 } = quietWindowLoad(deps)
  if (load1 === null || load5 === null || load1 >= CALIB_LOAD_BAND || load5 >= CALIB_LOAD5_MAX) {
    line(`status=FAIL 安静窗不满足（load1=${load1 ?? '未知'} / load5=${load5 ?? '未知'}，要求 1min<${CALIB_LOAD_BAND} 且 5min<${CALIB_LOAD5_MAX}）——基线必须安静窗测。恢复：负载降后重跑同命令（已落盘包自动跳过，不重测）`)
    return null
  }
  return { load1, load5 }
}

/** 校准中间态 _meta 装配：schema v2 / rounds / inProgress / skipPkgs / 摘除 v1 noise。 */
function applyCalibrationMeta(snapshot, args) {
  snapshot._meta.schemaVersion = 2
  snapshot._meta.rounds = args.rounds
  snapshot._meta.calibrationInProgress = true
  snapshot._meta.skipPkgs = snapshot._meta.skipPkgs ?? []
  delete snapshot._meta.noise // v1 遗留噪声段：v2 的噪声基在包条目内（各 *Range），整体摘除
}

/** 续测分区：已落盘（有基线或登记零收集）跳过，其余待测。 */
function partitionDoneTodo(snapshot, pkgs, line) {
  const done = pkgs.filter((p) => snapshot.packages[p] || snapshot._meta.skipPkgs.includes(p))
  const todo = pkgs.filter((p) => !done.includes(p))
  if (done.length > 0) line(`续测：${done.length} 包已有基线跳过，本轮待测 ${todo.length} 包`)
  return { done, todo }
}

/** todo 为空的收尾：--only 批测保持中间态（防半量快照启用判定），全量运行正式收尾。 */
function finishEmptyTodo(deps, args, snapshot, model, line) {
  // 收尾只属于全量运行：--only 批测（断点续测驱动）跑完保持中间态，防止半量快照被当成
  // 完整校准启用（门会发现快照已校准而拒绝后续批次续测）
  if (args.only) {
    deps.writeText(SNAPSHOT_REL, `${JSON.stringify(snapshot, null, 2)}\n`)
    line('status=PASS 本批次无可测包，保持校准中间态（machineClass 未写）；全量收尾：去掉 --only 重跑同命令')
    return { exitCode: 0 }
  }
  finalizeCalibration(deps, snapshot, model, line)
  return { exitCode: 0 }
}

/** 批次测完的收尾：--only 保持中间态，全量正式收尾。 */
function finishBatch(deps, args, snapshot, model, line) {
  if (args.only) {
    line('status=PASS 本批次完成，保持校准中间态（machineClass 未写）；全量收尾：去掉 --only 重跑同命令')
    return { exitCode: 0 }
  }
  finalizeCalibration(deps, snapshot, model, line)
  return { exitCode: 0 }
}

/**
 * 校准主流程（deps 注入）。未校准占位快照 = 全新生成或断点续测（已落盘包自动跳过）；
 * 已校准快照拒绝重跑（重校准 = 显式把 machineClass 置回 PENDING-CALIBRATION 并清 packages）。
 * 中间态逐包写盘且 machineClass 保持 PENDING（门恒 SKIP，不会拿半成品快照判定）。
 */
export function runCalibration(deps, args) {
  const lines = []
  const line = (text) => lines.push(`[test-growth-gate] ${text}`)

  const pre = calibrationPrecheck(deps, args, line)
  if (pre.error !== undefined) return { exitCode: pre.error, lines }
  const { snapshot, model } = pre
  const pkgRes = resolveCalibrationPkgs(deps, args, line)
  if (pkgRes.error !== undefined) return { exitCode: pkgRes.error, lines }
  const pkgs = pkgRes.pkgs

  // 安静窗前置：load1<15 且 load5<20（失真负载测出的基线会把噪声固化进快照）
  const quiet = ensureQuietWindow(deps, line)
  if (quiet === null) return { exitCode: 1, lines }

  // 收集集合改变器剥离（与门测量同口径：默认档）
  const childEnv = stripCalibrationEnv(deps, line)

  applyCalibrationMeta(snapshot, args)
  const { todo } = partitionDoneTodo(snapshot, pkgs, line)
  if (todo.length === 0) {
    const r = finishEmptyTodo(deps, args, snapshot, model, line)
    return { exitCode: r.exitCode, lines }
  }
  line(`安静窗满足（load1=${quiet.load1} / load5=${quiet.load5}），开始逐包 ${args.rounds} 连测（包间串行）`)

  for (const pkg of todo) {
    const r = calibratePackage(deps, pkg, args, snapshot, childEnv, line)
    if (r.outcome === 'stop') return { exitCode: r.exitCode, lines }
  }

  const r = finishBatch(deps, args, snapshot, model, line)
  return { exitCode: r.exitCode, lines }
}

/** 校准收尾：写入正式 _meta（machineClass / loadBand / calibratedAt / rounds / schemaVersion），
 *  摘除中间态标记。所有包已落盘（或 todo 为空的纯续测收尾）。 */
function finalizeCalibration(deps, snapshot, model, line) {
  snapshot._meta.note = '增长快照基线（schema v2）：由 node scripts/test-growth-gate.mjs --calibrate 在标定机安静窗逐包连测生成；schema 语义见 scripts/test-growth-gate.mjs 头注释。'
  snapshot._meta.machineClass = model.trim()
  snapshot._meta.loadBand = CALIB_LOAD_BAND
  snapshot._meta.calibratedAt = new Date(deps.nowMs()).toISOString().slice(0, 10)
  delete snapshot._meta.calibrationInProgress
  deps.writeText(SNAPSHOT_REL, `${JSON.stringify(snapshot, null, 2)}\n`)
  const baselinePkgs = Object.keys(snapshot.packages)
  const totalFiles = baselinePkgs.reduce((s, p) => s + snapshot.packages[p].files, 0)
  const totalSuite = round3(baselinePkgs.reduce((s, p) => s + snapshot.packages[p].suiteSeconds, 0))
  const maxSuiteRange = baselinePkgs.length > 0 ? round3(Math.max(...baselinePkgs.map((p) => snapshot.packages[p].suiteRange ?? 0))) : 0
  const maxWallRange = baselinePkgs.length > 0 ? round3(Math.max(...baselinePkgs.map((p) => snapshot.packages[p].wallSeconds?.range ?? 0))) : 0
  line(`校准完成：${baselinePkgs.length} 包基线（总 files=${totalFiles}，总 suiteSeconds=${totalSuite}s），零收集 skip ${snapshot._meta.skipPkgs.length} 包，suiteSeconds 最大极差 ${maxSuiteRange}s，wallSeconds 最大极差 ${maxWallRange}s`)
  line(`快照已写入：${SNAPSHOT_REL}`)
  line('status=PASS 校准完成（后续门判定按此基线执行）')
}

/** 快照数值上调收集（递归数值叶比较）。只比较两侧都存在的键：ref 缺键 = 新增条目不比较；
 *  双对象递归；双数值且 cur > ref 记上调。返回 [{ path, ref, cur }]。 */
export function collectNumericRaises(ref, cur, path = '') {
  const out = []
  if (typeof ref === 'number' && typeof cur === 'number') {
    if (cur > ref) out.push({ path, ref, cur })
    return out
  }
  if (ref && cur && typeof ref === 'object' && typeof cur === 'object') {
    for (const [k, v] of Object.entries(cur)) {
      if (!(k in ref)) continue
      out.push(...collectNumericRaises(ref[k], v, path ? `${path}.${k}` : k))
    }
  }
  return out
}

/** 读取并校验两侧快照（工作区 + <base>:）。合法返回 { refSnap, curSnap }；不合法返回
 *  { error: <exitCode> }（对比基点无快照 = 无基线可查，PASS 出声）。 */
function readSnapshotPair(deps, args, line) {
  let refText
  try {
    refText = deps.git(['show', `${args.base}:${SNAPSHOT_REL}`])
  } catch (e) {
    line(`status=PASS 无法读取 ${args.base}:${SNAPSHOT_REL}（${String(e.message).split('\n')[0]}）——对比基点尚无快照，无一致性基线可查`)
    return { error: 0 }
  }
  let refSnap
  try {
    refSnap = JSON.parse(refText)
  } catch {
    line(`用法/环境错误：${args.base}:${SNAPSHOT_REL} 不是合法 JSON，一致性比对无从进行`)
    return { error: 2 }
  }
  const curSnap = deps.readJson(SNAPSHOT_REL)
  if (!refSnap || typeof refSnap !== 'object' || typeof refSnap.packages !== 'object' || !refSnap.packages ||
      !curSnap || typeof curSnap !== 'object' || typeof curSnap.packages !== 'object' || !curSnap.packages) {
    line(`用法/环境错误：快照结构不合法（工作区或 ${args.base} 侧缺 _meta/packages），一致性比对无从进行`)
    return { error: 2 }
  }
  return { refSnap, curSnap }
}

/** 未留痕上调清单：两侧共有包键内的数值上调中，未被 _meta.updates 覆盖者。
 *  返回 { uncovered: [{ pkg, raises }], coveredCount }。 */
function collectUncoveredRaises(refSnap, curSnap) {
  const updateKeySets = (curSnap._meta?.updates ?? [])
    .filter((u) => u && Array.isArray(u.keys))
    .map((u) => u.keys)
  const covered = (pkg) => updateKeySets.some((keys) => keys.includes('*') || keys.includes(pkg))

  const uncovered = []
  let coveredCount = 0
  for (const [pkg, cur] of Object.entries(curSnap.packages)) {
    const ref = refSnap.packages[pkg]
    if (!ref) continue // 新键不比较
    const raises = collectNumericRaises(ref, cur)
    if (raises.length === 0) continue
    if (covered(pkg)) {
      coveredCount += 1
      continue
    }
    uncovered.push({ pkg, raises })
  }
  return { uncovered, coveredCount }
}

/** 快照一致性校验（--check-snapshot）：工作区快照 vs <base>:快照。两侧都存在的包键内
 *  任何数值上调，必须有覆盖该包键的 _meta.updates 条目（keys 含包目录或 '*' = 全量重校准
 *  放行），否则 exit 1。只读，不写快照。 */
export function runSnapshotCheck(deps, args) {
  const lines = []
  const line = (text) => lines.push(`[test-growth-gate] ${text}`)

  const pair = readSnapshotPair(deps, args, line)
  if (pair.error !== undefined) return { exitCode: pair.error, lines }
  const { refSnap, curSnap } = pair
  const { uncovered, coveredCount } = collectUncoveredRaises(refSnap, curSnap)

  if (uncovered.length > 0) {
    line(`快照一致性违反：相对 ${args.base} 存在未留痕上调（须 _meta.updates 覆盖，或走人工裁决 accept）`)
    for (const { pkg, raises } of uncovered) {
      for (const r of raises) {
        line(`  - ${pkg} ${r.path}：${r.ref} → ${r.cur}`)
      }
    }
    line(`status=FAIL 快照相对 ${args.base} 存在未留痕上调（${uncovered.length} 包）——留痕通道：_meta.updates（keys 含 '*' 视为全量重校准放行）`)
    return { exitCode: 1, lines }
  }
  line(`status=PASS 快照一致性检查通过（对比 ${args.base}；${coveredCount} 包上调已留痕覆盖，其余无数值上调）`)
  return { exitCode: 0, lines }
}

/** 快照结构面：存在 + _meta/packages 齐 + 已校准 + schema v2。不满足返回 SKIP exitCode。 */
function gateSnapshotReady(deps, line) {
  const snapshot = deps.readJson(SNAPSHOT_REL)
  if (!snapshot || typeof snapshot !== 'object' || !snapshot._meta || typeof snapshot.packages !== 'object' || !snapshot.packages) {
    line(`status=SKIP 快照缺失或结构不合法（${SNAPSHOT_REL}）——门不判红。恢复：校准轮生成快照（schemaVersion=2 + machineClass/loadBand + 各包基线）`)
    return { skip: 0 }
  }
  if (snapshot._meta.machineClass === 'PENDING-CALIBRATION') {
    line('status=SKIP 快照未校准（machineClass=PENDING-CALIBRATION）——真实基线由校准轮登记后才启用判定')
    return { skip: 0 }
  }
  if (snapshot._meta.schemaVersion !== 2) {
    line(`status=SKIP 快照 schema v${snapshot._meta.schemaVersion ?? '?'} 待重校准（门判定要求 v2）——阈值体系与条目形状已升级，由校准轮重采后启用`)
    return { skip: 0 }
  }
  return { snapshot }
}

/** 标定机与负载面：机器型号一致 + loadBand 已登记 + load1 在带宽内。 */
function gateMachineReady(deps, snapshot, line) {
  const model = deps.sysctl('hw.model')
  if (!model || model.trim() !== snapshot._meta.machineClass) {
    line(`status=SKIP 机器型号不一致（快照 ${snapshot._meta.machineClass}，本机 ${model || '未知'}）——增长判定只在标定机有效，其他机器（含 CI runner）不套用`)
    return { skip: 0 }
  }
  const loadBand = snapshot._meta.loadBand
  const load1 = load1FromLoadavg(deps.loadAvg?.())
  if (!Number.isFinite(loadBand)) {
    line('status=SKIP 快照未校准（_meta.loadBand 缺失）——负载带宽未登记，耗时不可比')
    return { skip: 0 }
  }
  if (load1 === null || load1 > loadBand) {
    line(`status=SKIP 1 分钟负载超出快照带宽（load1=${load1 ?? '未知'}，loadBand=${loadBand}）——负载失真会污染耗时判定，等安静窗重跑`)
    return { skip: 0 }
  }
  return {}
}

/** 环境前置（SKIP 分支：不判红，WARN 出声——防假红的必要代价）。
 *  返回 { snapshot } 继续判定，或 { skip: <exitCode> }。 */
function gatePreconditions(deps, line) {
  const snap = gateSnapshotReady(deps, line)
  if (snap.skip !== undefined) return snap
  const machine = gateMachineReady(deps, snap.snapshot, line)
  if (machine.skip !== undefined) return machine
  return { snapshot: snap.snapshot }
}

/** 收集集合改变器剥离：不 SKIP（剥离后即恢复默认档口径），但必须 WARN 出声。 */
function stripCollectionEnv(deps, line) {
  const childEnv = { ...deps.env }
  const polluted = COLLECTION_ENV_KEYS.filter((k) => childEnv[k])
  for (const k of polluted) delete childEnv[k]
  if (polluted.length > 0) line(`WARN 已从子进程 env 剥离 ${polluted.join(' / ')}（会改变测试收集集合，快照比对必须默认档口径）`)
  return childEnv
}

/** 三点 diff：定 base → merge-base → 改动文件清单。返回 { mergeBase, changedFiles } 或 { error }。 */
function resolveGateDiff(deps, args, line) {
  let baseRef = args.base
  if (!baseRef) {
    for (const ref of ['github/main', 'main']) {
      try {
        const b = deps.git(['merge-base', ref, 'HEAD']).trim()
        if (b) { baseRef = ref; break }
      } catch {
        // ref 不可解析 → 试下一个
      }
    }
    if (!baseRef) {
      line('用法/环境错误：--base 未传且 github/main / main 均不可解析，选包无从界定。恢复：node scripts/test-growth-gate.mjs --base <ref> 显式指定合并基点')
      return { error: 2 }
    }
    line('WARN base 缺省 = merge-base(github/main, HEAD)，选包可能覆盖整条 dev 线（dev-merge / PR 收尾应显式传 merge-base 口径）')
  }
  let mergeBase
  try {
    mergeBase = deps.git(['merge-base', baseRef, 'HEAD']).trim()
  } catch (e) {
    line(`用法/环境错误：git merge-base ${baseRef} HEAD 失败（${String(e.message).split('\n')[0]}）。恢复：--base 传可解析的 ref`)
    return { error: 2 }
  }
  let changedFiles
  try {
    changedFiles = deps.git(['diff', '--name-only', mergeBase]).split('\n').map((s) => s.trim()).filter(Boolean)
  } catch (e) {
    line(`用法/环境错误：git diff --name-only ${mergeBase} 失败（${String(e.message).split('\n')[0]}）。恢复：--base 传可解析的 ref`)
    return { error: 2 }
  }
  return { mergeBase, changedFiles }
}

/** diff 文件 → 触达包集合（共享收集输入变更 → 全包保守触发）。 */
function selectGatePackages(deps, changedFiles, line) {
  const pkgs = collectWorkspacePkgs(deps)
  const testScriptDirs = new Set(pkgs.filter((p) => p.hasTest).map((p) => p.dir))
  const sharedHits = []
  const touchedDirs = new Set()
  for (const f of changedFiles) {
    if (sharedInputHit(f)) sharedHits.push(f)
    const pkg = packageForFile(f)
    if (pkg) touchedDirs.add(pkg)
  }
  let selected
  if (sharedHits.length > 0) {
    selected = new Set(testScriptDirs)
    line(`WARN 共享收集输入变更（${sharedHits.join(', ')}）→ 全包触发（保守策略：默认档收集集合可能全体漂移）`)
  } else {
    selected = expandReverseClosure([...touchedDirs], pkgs)
  }
  const noScriptPkgs = [...selected].filter((d) => !testScriptDirs.has(d)).sort()
  const toMeasure = [...selected].filter((d) => testScriptDirs.has(d)).sort()
  for (const p of noScriptPkgs) line(`披露跳过：${p} 无 test script 或非 workspace 包（不参与测量，不判失败）`)
  return { selected, noScriptPkgs, toMeasure }
}

/** 需人工裁决判定：零收集登记漂移 / 首见包无基线；有基线则阈值判定。 */
function needsHumanOrJudge(pkg, current, baseline, skipRegistered) {
  if (skipRegistered.has(pkg)) {
    return { needsHuman: `包 ${pkg} 校准时登记零收集（_meta.skipPkgs），本轮出现非零收集——收集集合漂移，需人工裁决` }
  }
  if (!baseline) {
    return { needsHuman: `首见包 ${pkg} 无基线条目（快照无记录）——增长门不自动登记基线，需人工裁决` }
  }
  return { judge: judgePackage(current, baseline) }
}

/** needs-human / 阈值违规的裁决词与 FAIL 归属（covered = accept 覆写即视为已裁决）。 */
function verdictOf(needsHuman, judge, covered, line) {
  if (needsHuman) {
    if (covered) return { verdict: '已裁决（accept 覆写）', hasFail: false }
    line(`needs-human: ${needsHuman}`)
    return { verdict: 'FAIL', hasFail: true }
  }
  if (judge.violations.length > 0) {
    if (!covered) return { verdict: 'FAIL', hasFail: true }
    return { verdict: 'FAIL→已裁决（accept 覆写）', hasFail: false }
  }
  return { verdict: 'PASS', hasFail: false }
}

/** judge 明细披露：违规 + 修复动作 + WARN。 */
function discloseJudgeDetail(judge, line) {
  if (!judge) return
  for (const v of judge.violations) {
    line(`  - ${v.message}`)
    if (v.fix) line(`    ${v.fix}`)
  }
  for (const w of judge.warns) line(`  WARN ${w}`)
}

/** 单包裁决（测量失败 / 首见包 / 零收集登记漂移 / 阈值判定），返回本包是否造成 FAIL。
 *  裁决行与明细行经 line 披露。 */
function adjudicatePackage(pkg, current, baseline, failures, skipRegistered, covered, line) {
  const violations = failures.get(pkg)
  if (violations) {
    line(`包 ${pkg}：测量失败`)
    for (const v of violations) {
      line(`  - ${v.message}`)
      if (v.fix) line(`    ${v.fix}`)
    }
    return true
  }
  if (!current) return false // 零收集 skip 包
  const { needsHuman, judge } = needsHumanOrJudge(pkg, current, baseline, skipRegistered)
  const { verdict, hasFail } = verdictOf(needsHuman, judge, covered, line)
  line(`包 ${pkg}：${verdict}（files ${current.files}${baseline ? `，快照 ${baseline.files}` : '，首见'}）`)
  discloseJudgeDetail(judge, line)
  return hasFail
}

/** 快照更新状态机：常规运行不写快照；accept（reason + accept-keys）才覆写指定包。 */
function applyAcceptOverwrite(deps, args, snapshot, toMeasure, measured, keySet, line, nowIso) {
  const written = []
  for (const pkg of toMeasure) {
    if (!keySet.has(pkg)) continue
    const current = measured.get(pkg)
    if (!current) continue // 测量失败 / 零收集：无有效测量可覆写
    snapshot.packages[pkg] = entryFromCurrent(current, nowIso)
    written.push(pkg)
  }
  const noopKeys = (args.acceptKeys ?? []).filter((k) => !written.includes(k))
  if (noopKeys.length > 0) line(`WARN 指定的 accept 键中本次未产生覆写（未触达 / 测量失败 / 零收集）：${noopKeys.join(', ')}`)
  if (written.length > 0) {
    snapshot._meta.updates = [...(snapshot._meta.updates ?? []), { date: nowIso.slice(0, 10), reason: args.reason, keys: written }]
    deps.writeText(SNAPSHOT_REL, `${JSON.stringify(snapshot, null, 2)}\n`)
    line(`accept 覆写已写盘：${written.join(', ')}（_meta.updates 已留痕；覆写条目 range 置 0，阈值回落地板口径）`)
    line(`快照已更新：${SNAPSHOT_REL}`)
  }
}

/**
 * 门主流程（deps 注入，runGrowthGate 不直接触 IO/env/子进程）。返回 { exitCode, lines }，
 * lines 已带 [test-growth-gate] 前缀（CLI 逐行打印；quality-gates 接线取 stdout 尾部作 detail）。
 */
export function runGrowthGate(deps, args) {
  const lines = []
  const line = (text) => lines.push(`[test-growth-gate] ${text}`)

  const pre = gatePreconditions(deps, line)
  if (pre.skip !== undefined) return { exitCode: pre.skip, lines }
  const { snapshot } = pre

  const childEnv = stripCollectionEnv(deps, line)

  const diff = resolveGateDiff(deps, args, line)
  if (diff.error !== undefined) return { exitCode: diff.error, lines }
  const { mergeBase, changedFiles } = diff

  const { selected, noScriptPkgs, toMeasure } = selectGatePackages(deps, changedFiles, line)
  if (selected.size === 0) {
    line(`status=PASS base=${mergeBase} 无触达包，增长门无事可查`)
    return { exitCode: 0, lines }
  }

  // ── 测量（每触达包一次运行；junit 时间与墙钟同源产出）─────────────────
  const measured = new Map()
  const failures = new Map()
  const skipPkgs = []
  for (const pkg of toMeasure) {
    const r = measurePackage(deps, pkg, childEnv)
    if (r.kind === 'ok') measured.set(pkg, r.current)
    else if (r.kind === 'skip') skipPkgs.push(pkg)
    else if (r.kind === 'fail') failures.set(pkg, r.violations)
    else skipPkgs.push(pkg) // noscript：理论不可达（toMeasure 已按 hasTest 过滤），防御性按跳过披露
  }
  if (skipPkgs.length > 0) line(`零收集包（本轮无收集，不判失败）：${skipPkgs.join(', ')}`)

  // ── 判定（首见包 / 零收集转非零 → needs-human；accept 覆盖的违规视为已裁决）──
  const nowIso = new Date(deps.nowMs()).toISOString()
  const skipRegistered = new Set(snapshot._meta.skipPkgs ?? [])
  const keySet = args.accept ? new Set(args.acceptKeys ?? []) : new Set()
  let hasFail = false
  for (const pkg of toMeasure) {
    if (adjudicatePackage(pkg, measured.get(pkg), snapshot.packages[pkg], failures, skipRegistered, keySet.has(pkg), line)) hasFail = true
  }

  applyAcceptOverwrite(deps, args, snapshot, toMeasure, measured, keySet, line, nowIso)

  if (hasFail) {
    line(`status=FAIL base=${mergeBase} 触达 ${selected.size} 包，存在超阈值/测量失败/需人工裁决条目`)
    return { exitCode: 1, lines }
  }
  line(`status=PASS base=${mergeBase} 触达 ${selected.size} 包（零收集 skip ${skipPkgs.length}，无 test script 披露 ${noScriptPkgs.length}），无超阈值增长`)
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
  const { exitCode, lines } = args.checkSnapshot
    ? runSnapshotCheck(createGateDeps(), args)
    : args.calibrate
      ? runCalibration(createGateDeps(), args)
      : runGrowthGate(createGateDeps(), args)
  for (const l of lines) console.log(l)
  process.exit(exitCode)
}

// 被 import 时不执行（vitest 消费导出函数）；直接 node 执行时进 main
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2))
}
