#!/usr/bin/env node
/**
 * test-growth-gate.mjs —— 测试耗时增长快照门（快照 schema v3，进程树 CPU 口径）。
 *
 * 判什么：三点 diff（merge-base(base, HEAD)..HEAD）触达包 ∪ 工作区依赖反向闭包包的
 * 「默认档测试文件数（files）+ 进程树 CPU 总量（cpuSeconds = user+sys）」相对已提交
 * 快照的增长。补既有防线不覆盖的增量劣化：缓漂、同文件用例膨胀、分散小加量、
 * 装载时间劣化、改名/新增膨胀。
 *
 * 判定口径（2026-12-05 用户裁决，与 run-unit-tests.mjs 同源：负载无关的客观 CPU 值）：
 * 墙钟受并发负载（另一台会话跑门禁/索引）影响可膨胀数倍，进程树 CPU 不受影响——
 * 本门因此永久摆脱安静窗（负载带宽）依赖：校准不需要安静窗，门运行时不看负载。
 * CPU 棘轮一个口径同时覆盖 v2 的三轴（逐文件套件时间 / 包级聚合 / 墙钟棘轮）：
 * 同文件膨胀、分散小加量、装载劣化都在进程树 CPU 总量里显形。
 *
 * CPU 证据链：包命令用 /usr/bin/time -l -o <报告> 包裹（wait4 rusage 覆盖整棵已收割
 * 子树 pnpm→vitest→workers，短命子进程不丢），报告落 gitignored 的 test-results/，
 * 读侧 parseTimeReport 复用 scripts/run-unit-tests.mjs 实现（禁止第二份实现）。
 * /usr/bin/time 不可用或报告缺失/不可解析 → FAIL（fail-visible，校准与门都要求
 * CPU 证据，不做墙钟降级）。
 *
 * 阈值体系（自身噪声倍数，基 = 校准轮中位数与极差）：
 *   files 增长 > +1 硬红（恰 +1 → WARN 提示并簇）
 *   cpuSeconds 棘轮：delta > max(2s, 2×cpuRange, 25%×cpuMedian)
 *   整体聚合轴：ΣcpuSeconds 涨幅 > 10%（单包阈放宽后的系统性劣化拦截）
 *
 * 快照 schema（v3，单一事实源 = scripts/test-growth-snapshot.json，随校准轮更新入库）：
 *   _meta.schemaVersion           3；门运行时遇非 3 → 整体 SKIP（待重校准）
 *   _meta.machineClass            标定机型号（sysctl hw.model 原值）；"PENDING-CALIBRATION"
 *                                 = 未校准占位，门恒 SKIP
 *   _meta.calibratedAt / rounds   校准日期（ISO 日期）与每包连测轮数
 *   _meta.skipPkgs[]              校准时零收集的包（无基线条目；门运行时出现非零收集 → needs-human）
 *   _meta.updates[]               上调留痕 { date, reason, keys }；keys 含 '*' = 全量重校准
 *                                 放行（--check-snapshot 的豁免标记）
 *   packages[<pkgDir>]            { files, cpuSeconds: {median, range}, measuredAt }
 *
 * 用法：
 *   node scripts/test-growth-gate.mjs [--base <ref>]
 *   node scripts/test-growth-gate.mjs --calibrate [--rounds <n>] [--only <pkg,...>]
 *   node scripts/test-growth-gate.mjs --check-snapshot --base <ref>
 *
 * --accept 语义：必须与 --reason（裁决理由）和 --accept-keys（指定包）组合，由执行 agent
 * 人工执行（形态见 AGENTS.md 测试节）；效果 = 把指定包条目覆写为本次测量
 * （cpuSeconds.range 字段置 0，阈值回落地板口径）并追加 _meta.updates 留痕。常规运行
 * （无 accept）不写快照；首见包 / 零收集转非零判 FAIL 并输出一行 `needs-human: <原因>`
 * （跨仓 workflow 据此短路 fixer），门自身不自动登记基线。登记与放宽的裁决分野：首见包
 * 登记 = 建基线非放宽，执行 agent 确认该包测试耗时已正面收敛后直接执行（2026-12-22
 * 裁决，不逐次问用户）；既有包基线上调 = 真放宽，须用户裁决。
 *
 * --calibrate（校准轮，生成/续测基线快照；与 --base / --accept 族 / --check-snapshot 互斥）：
 *   清单 = 全部带 test script 的 workspace 包（前缀族与 packageForFile 同源）；逐包 N 连测
 *   （默认 10，同包背靠背、包间串行），任一包任一轮 FAIL 即停（基线必须全绿）。每包
 *   files / cpuSeconds 取轮间中位数，cpuSeconds 极差落条目内（判定阈值的噪声基）。
 *   零收集 = vitest exit 0 且无 junit；exit≠0 一律 FAIL（输出字样不作豁免）。CPU 口径
 *   负载无关，无安静窗前置（这正是 v3 摆脱负载带宽依赖的目的）。已完成包逐包落盘
 *   （machineClass 保持 PENDING 占位，门不误启用），重跑同命令自动续测。已校准快照
 *   拒绝重跑（重校准 = 手工把 machineClass 置回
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
 * - 环境前置：快照缺失 / 未校准 / schema 非 v3、machineClass 不一致 → SKIP + WARN
 *   （不判红，防跨机器假红）；CPU 口径负载无关，无安静窗 / 负载带宽 SKIP（v2 语义退役）。
 *   TAIJI_TEST_INTEGRATION / TAIJI_TEST_DOMAIN
 *   非空 → 从子进程 env 剥离并 WARN（两者会改变测试收集集合，默认档口径必须干净），不 SKIP。
 * - 门内不输出任何可复制的 --accept 命令形态（FAIL 修复建议、参数报错、结果消息均只给
 *   语义与恢复方向）——防自动化 agent 从输出自抄放宽命令自绿；确需放宽由用户裁决后人工执行。
 */
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
// CPU 报告解析单源复用（runner 主路径同一解析器，禁止第二份实现）
import { parseTimeReport } from './run-unit-tests.mjs'
// G2-2 收据写侧（门 PASS 后自己写凭证，读侧复用免重跑；协议 SSOT = scripts/gate-receipts.mjs）
import { createReceiptDeps, writeReceipt } from './gate-receipts.mjs'

export const SNAPSHOT_REL = 'scripts/test-growth-snapshot.json'

// ── 校准轮常量 ───────────────────────────────────────────────────────────
// CPU 计时包装：本门全部时间判定走进程树 CPU（user+sys），负载无关无安静窗；
// v2 的负载带宽常量（CALIB_LOAD_BAND / CALIB_LOAD5_MAX）随安静窗全链退役。
const TIME_BIN = '/usr/bin/time'
const TIME_REPORT_DIR = 'test-results'
export const TIME_REPORT_REL = `${TIME_REPORT_DIR}/growth-gate.time`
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
// needs-human 标记：非修复 agent 可解类 FAIL；跨仓 workflow 据此短路 fixer——首见包由执行 agent 正面登记基线后重跑（2026-12-22 裁决），零收集转非零需人工裁决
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

/** junit XML → { files }（files = <testsuite> 元素数；schema v3 判定只需要文件计数，
 *  v2 的逐文件套件时间轴已随 CPU 棘轮退役）。零 <testsuite> 元素 = null（零收集轮的
 *  空表单——junit reporter 经 taijiTestConfig DEFAULTS 统一注入后空收集也落盘 tests="0"，
 *  由调用方按零收集 skip 判读）。零依赖正则解析，不引新依赖。 */
export function parseJunitXml(xml) {
  const files = [...xml.matchAll(/<testsuite\b[^>]*>/g)].length
  if (files === 0) return null
  return { files }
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

/** CPU 棘轮：delta > max(2s, 2×cpuRange, 25%×cpuMedian) → 红。一个口径同时覆盖原三轴
 *  （v2 的逐文件套件时间 / 包级聚合 / 墙钟棘轮）：同文件膨胀、分散小加量、装载劣化
 *  都在进程树 CPU 总量里显形，且负载无关。 */
function judgeCpuRatchet(current, baseline, violations) {
  const bc = baseline.cpuSeconds
  const cc = current.cpuSeconds
  if (!bc || typeof cc !== 'number') return
  const delta = cc - bc.median
  // CPU 百分比阈 25%（2026-12-09 用户裁决）：混合核机器上 vitest worker 落 P/E 核由调度器
  // 逐轮决定，实测门测膨胀 +11%~+24.8%（taskpolicy 实验：同指令数 E 核 CPU 秒 2.36 倍），
  // 10% 阈在漂移下误报；25% 封顶覆盖全部实测漂移，系统性劣化由聚合轴拦截。
  const threshold = Math.max(2, 2 * (bc.range ?? 0), 0.25 * bc.median)
  if (delta > threshold) {
    violations.push({
      message: `cpuSeconds 棘轮：${bc.median.toFixed(2)}s → ${cc.toFixed(2)}s（delta +${delta.toFixed(2)}s > 阈值 ${threshold.toFixed(2)}s，基线 median ${bc.median}s / range ${bc.range ?? 0}s）——进程树 CPU 总量超阈（同文件膨胀/分散小加量/装载劣化都在此显形，负载无关）`,
      fix: `恢复动作：缩减新增用例规模 / 并簇到既有文件 / 排查顶层 import 装载开销；${RELAX_HINT}`,
    })
  }
}

/** 单包判定（快照 v3 条目 vs 本次测量）。返回 { status, violations, warns }。
 *  阈值全部派生自基线自身的中位数/极差（自身噪声倍数）。files 计数 + CPU 棘轮
 *  两轴：CPU 棘轮一个口径同时覆盖原三轴（同文件膨胀/分散小加量/装载劣化都在
 *  进程树 CPU 总量里显形，且负载无关）。无基线的首见包由门主流程判 needs-human，
 *  不进本函数。 */
export function judgePackage(current, baseline) {
  const violations = []
  const warns = []
  judgeFileCount(current, baseline, violations, warns)
  judgeCpuRatchet(current, baseline, violations)
  return { status: violations.length > 0 ? 'FAIL' : 'PASS', violations, warns }
}

/** accept 覆写条目：单次测量无极差信息，cpuSeconds.range 字段置 0（阈值回落地板口径——收紧方向）。 */
function entryFromCurrent(current, measuredAt) {
  return {
    files: current.files,
    cpuSeconds: { median: round3(current.cpuSeconds ?? 0), range: 0 },
    measuredAt,
  }
}

/** 单包测量：删 junit 与 CPU 报告 → 记起点 → /usr/bin/time 包裹跑包自己的 test 入口
 *  （wait4 rusage = 进程树 CPU）→ 读 CPU 报告 → 校验 junit 新鲜 → 装配 { files, cpuSeconds }。
 *  零收集正向判定 = exit 0 且无 junit，或 junit 落盘但零 <testsuite>（taijiTestConfig
 *  DEFAULTS 统一注入 junit reporter 后，空收集轮也会落盘 tests="0" 的空表单——全集成门控
 *  包的默认档合法终态，口径与各包 vitest config「默认档零收集是合法终态」注释一致）→ skip；
 *  exit≠0（无论输出字样）→ FAIL；CPU 报告缺失/不可解析 → FAIL（fail-visible：校准与门
 *  都要求 CPU 证据，不做墙钟降级）。
 *  返回 { kind:'ok', current } | { kind:'skip' } | { kind:'noscript' } | { kind:'fail', violations }。 */
function measurePackage(deps, pkg, childEnv) {
  const pkgJson = deps.readJson(`${pkg}/package.json`)
  if (!pkgJson || !pkgJson.scripts?.test) return { kind: 'noscript' }
  const junitRel = junitRelPathForPkg(pkg)
  deps.rmFile(junitRel)
  deps.ensureDir?.(TIME_REPORT_DIR)
  deps.rmFile(TIME_REPORT_REL)
  const startMs = deps.nowMs()
  const r = deps.exec(TIME_BIN, ['-l', '-o', TIME_REPORT_REL, 'pnpm', '--filter', `./${pkg}`, 'run', 'test'], '', childEnv)
  const endMs = deps.nowMs()
  if (r.error) {
    return {
      kind: 'fail',
      violations: [{
        message: `CPU 计时包装执行异常（${r.error.message}）：${pkg} 未能测量（status=${r.status ?? '无'}）。常见根因：/usr/bin/time 不在预期路径（非 BSD time 环境）或 spawnSync 输出管道溢出（ENOBUFS，测试输出超 maxBuffer）。恢复：前者核对 /usr/bin/time 可用性（本门要求 CPU 证据，不做墙钟降级），后者核对该包 stderr 刷屏源`,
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
  const reportText = deps.readText(TIME_REPORT_REL)
  const cpuSeconds = reportText === null ? null : parseTimeReport(reportText)?.total ?? null
  if (typeof cpuSeconds !== 'number' || !Number.isFinite(cpuSeconds)) {
    return {
      kind: 'fail',
      violations: [{
        message: `CPU 报告缺失或不可解析（${TIME_REPORT_REL}）——进程树 CPU 证据不可得，本门不做墙钟降级。常见根因：/usr/bin/time 不可用（非 BSD time 环境）或报告文件被外部清除。恢复：核对 /usr/bin/time -l -o <file> true 可产出报告后重跑本门`,
      }],
    }
  }
  return judgeFreshJunit(deps, pkg, junitRel, startMs, endMs, cpuSeconds)
}

/** 新鲜 junit 判读 + cpuSeconds 装配（exit 0 之后）：缺失 / 零 testsuite = 零收集 skip；
 *  早于起点 = 污染 FAIL；有 testsuite = 有效测量（files + cpuSeconds，schema v3 current）。 */
function judgeFreshJunit(deps, pkg, junitRel, startMs, endMs, cpuSeconds) {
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
      files: parsed.files,
      cpuSeconds,
      measuredAt: new Date(deps.nowMs()).toISOString(),
    },
  }
}

function outTail(r) {
  return ((r.stdout || '') + (r.stderr || '')).trim().split('\n').slice(-8).join('\n    ')
}

/**
 * N 轮测量聚合（校准快照条目，schema v3）。files / cpuSeconds = 轮间中位数；
 * cpuSeconds 极差落条目内，直接充当判定阈值的噪声基（CPU 口径负载无关）。
 */
export function aggregateRounds(rounds) {
  const cpus = rounds.map((r) => r.cpuSeconds ?? 0)
  return {
    files: median(rounds.map((r) => r.files)),
    cpuSeconds: { median: round3(median(cpus)), range: round3(Math.max(...cpus) - Math.min(...cpus)) },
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
 *  中间态落盘由调用方统一承担）。CPU 口径负载无关，无测量中途负载护栏（v2 语义退役）。 */
function calibratePackage(deps, pkg, args, snapshot, childEnv, line) {
  const writeIntermediate = () => deps.writeText(SNAPSHOT_REL, `${JSON.stringify(snapshot, null, 2)}\n`)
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
    line(`包 ${pkg}：files=${agg.files}，cpuSeconds=${agg.cpuSeconds.median}s（极差 ${agg.cpuSeconds.range}s）`)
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

/** 校准中间态 _meta 装配：schema v3 / rounds / inProgress / skipPkgs / 摘除 v1/v2 遗留段。 */
function applyCalibrationMeta(snapshot, args) {
  snapshot._meta.schemaVersion = 3
  snapshot._meta.rounds = args.rounds
  snapshot._meta.calibrationInProgress = true
  snapshot._meta.skipPkgs = snapshot._meta.skipPkgs ?? []
  delete snapshot._meta.noise // v1 遗留噪声段：v3 的噪声基在包条目内（cpuSeconds.range），整体摘除
  delete snapshot._meta.loadBand // v2 负载带宽段：CPU 口径负载无关，整体退役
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

  // 收集集合改变器剥离（与门测量同口径：默认档）
  const childEnv = stripCalibrationEnv(deps, line)

  applyCalibrationMeta(snapshot, args)
  const { todo } = partitionDoneTodo(snapshot, pkgs, line)
  if (todo.length === 0) {
    const r = finishEmptyTodo(deps, args, snapshot, model, line)
    return { exitCode: r.exitCode, lines }
  }
  line(`开始逐包 ${args.rounds} 连测（包间串行；进程树 CPU 口径，负载无关无安静窗）`)

  for (const pkg of todo) {
    const r = calibratePackage(deps, pkg, args, snapshot, childEnv, line)
    if (r.outcome === 'stop') return { exitCode: r.exitCode, lines }
  }

  const r = finishBatch(deps, args, snapshot, model, line)
  return { exitCode: r.exitCode, lines }
}

/** 校准收尾：写入正式 _meta（machineClass / calibratedAt / rounds / schemaVersion），
 *  摘除中间态标记与 v2 负载带宽段。所有包已落盘（或 todo 为空的纯续测收尾）。 */
function finalizeCalibration(deps, snapshot, model, line) {
  snapshot._meta.note = '增长快照基线（schema v3，进程树 CPU 口径）：由 node scripts/test-growth-gate.mjs --calibrate 在标定机逐包连测生成，CPU 负载无关无安静窗；schema 语义见 scripts/test-growth-gate.mjs 头注释。'
  snapshot._meta.machineClass = model.trim()
  snapshot._meta.calibratedAt = new Date(deps.nowMs()).toISOString().slice(0, 10)
  delete snapshot._meta.calibrationInProgress
  delete snapshot._meta.loadBand // v2 遗留：CPU 口径负载无关，负载带宽整体退役
  deps.writeText(SNAPSHOT_REL, `${JSON.stringify(snapshot, null, 2)}\n`)
  const baselinePkgs = Object.keys(snapshot.packages)
  const totalFiles = baselinePkgs.reduce((s, p) => s + snapshot.packages[p].files, 0)
  const totalCpu = round3(baselinePkgs.reduce((s, p) => s + (snapshot.packages[p].cpuSeconds?.median ?? 0), 0))
  const maxCpuRange = baselinePkgs.length > 0 ? round3(Math.max(...baselinePkgs.map((p) => snapshot.packages[p].cpuSeconds?.range ?? 0))) : 0
  line(`校准完成：${baselinePkgs.length} 包基线（总 files=${totalFiles}，总 cpuSeconds=${totalCpu}s），零收集 skip ${snapshot._meta.skipPkgs.length} 包，cpuSeconds 最大极差 ${maxCpuRange}s`)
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

/** 快照结构面：存在 + _meta/packages 齐 + 已校准 + schema v3。不满足返回 SKIP exitCode。 */
function gateSnapshotReady(deps, line) {
  const snapshot = deps.readJson(SNAPSHOT_REL)
  if (!snapshot || typeof snapshot !== 'object' || !snapshot._meta || typeof snapshot.packages !== 'object' || !snapshot.packages) {
    line(`status=SKIP 快照缺失或结构不合法（${SNAPSHOT_REL}）——门不判红。恢复：校准轮生成快照（schemaVersion=3 + machineClass + 各包基线）`)
    return { skip: 0 }
  }
  if (snapshot._meta.machineClass === 'PENDING-CALIBRATION') {
    line('status=SKIP 快照未校准（machineClass=PENDING-CALIBRATION）——真实基线由校准轮登记后才启用判定')
    return { skip: 0 }
  }
  if (snapshot._meta.schemaVersion !== 3) {
    line(`status=SKIP 快照 schema v${snapshot._meta.schemaVersion ?? '?'} 待重校准（门判定要求 v3）——口径已切换墙钟→进程树 CPU，阈值体系与条目形状已升级，由校准轮重采后启用`)
    return { skip: 0 }
  }
  return { snapshot }
}

/** 标定机一致：增长判定只在标定机有效，其他机器（含 CI runner）不套用。
 *  负载带宽检查已随 CPU 口径退役（负载无关）：v2 的 loadBand 缺失 / load1 超带 SKIP 全部删除。 */
function gateMachineReady(deps, snapshot, line) {
  const model = deps.sysctl('hw.model')
  if (!model || model.trim() !== snapshot._meta.machineClass) {
    line(`status=SKIP 机器型号不一致（快照 ${snapshot._meta.machineClass}，本机 ${model || '未知'}）——增长判定只在标定机有效，其他机器（含 CI runner）不套用`)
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
  return { mergeBase, changedFiles, baseRef }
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

/** 非 fixer 可解判定：零收集登记漂移（需人工裁决）/ 首见包无基线（执行 agent 正面登记基线，2026-12-22 裁决）；有基线则阈值判定。 */
function needsHumanOrJudge(pkg, current, baseline, skipRegistered) {
  if (skipRegistered.has(pkg)) {
    return { needsHuman: `包 ${pkg} 校准时登记零收集（_meta.skipPkgs），本轮出现非零收集——收集集合漂移，需人工裁决` }
  }
  if (!baseline) {
    return { needsHuman: `首见包 ${pkg} 无基线条目（快照无记录）——由执行 agent 正面登记基线（先确认该包测试耗时已正面收敛，明显浪费先优化再登记；建基线非放宽，2026-12-22 裁决不逐次问用户），登记并 commit 快照后重跑本门；禁止并走/删除测试规避登记` }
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
  const cpuNow = typeof current.cpuSeconds === 'number' ? `${current.cpuSeconds.toFixed(2)}s` : 'n/a'
  const cpuBase = baseline && typeof baseline.cpuSeconds?.median === 'number' ? `${baseline.cpuSeconds.median.toFixed(2)}s` : 'n/a'
  line(`包 ${pkg}：${verdict}（files ${current.files}${baseline ? `，快照 ${baseline.files}` : '，首见'}，cpu ${cpuNow}，基线 median ${cpuBase}）`)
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

/** 测量循环（每触达包一次运行；junit 时间与墙钟同源产出）。零收集包就地披露，
 *  返回 ok 测量 / 测量失败违规 / 零收集包三张表。 */
function measureGatePackages(deps, toMeasure, childEnv, line) {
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
  return { measured, failures, skipPkgs }
}

/** 整体聚合轴（2026-12-09 用户裁决）：单包阈放宽到 25% 后对系统性劣化的拦截——聚合
 *  后核放置方差抵消（实测单包最高 +21.0% 时 47 包总和仅 +3.2%），比例比单包紧。
 *  只对基线与实测双方均有 CPU 值的包求和；files 轴不进聚合（结构变化逐包判定）。
 *  返回是否超 10% 聚合阈，超阈就地输出明细与恢复动作。 */
function judgeAggregateCpuAxis(toMeasure, measured, snapshot, line) {
  let baseSum = 0
  let nowSum = 0
  for (const pkg of toMeasure) {
    const current = measured.get(pkg)
    const baseline = snapshot.packages[pkg]
    if (!current || !baseline || typeof current.cpuSeconds !== 'number' || typeof baseline.cpuSeconds?.median !== 'number') continue
    baseSum += baseline.cpuSeconds.median
    nowSum += current.cpuSeconds
  }
  if (baseSum > 0 && (nowSum - baseSum) / baseSum > 0.10) {
    line(`整体聚合：cpuSum ${baseSum.toFixed(2)}s → ${nowSum.toFixed(2)}s（+${(((nowSum - baseSum) / baseSum) * 100).toFixed(1)}%，超 10% 聚合阈——系统性劣化）`)
    line('  恢复动作：排查新增顶层 import 装载开销 / mock 重组件 / 拆套件')
    return true
  }
  return false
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
  const { mergeBase, changedFiles, baseRef } = diff

  const { selected, noScriptPkgs, toMeasure } = selectGatePackages(deps, changedFiles, line)
  if (selected.size === 0) {
    line(`status=PASS base=${mergeBase} 无触达包，增长门无事可查`)
    // baseRef 仅随 PASS 返回：收据写侧以此作比较基线锚（SKIP / FAIL / 用法错误无凭证可写）
    return { exitCode: 0, lines, baseRef }
  }

  // ── 测量（每触达包一次运行；junit 时间与墙钟同源产出）─────────────────
  const { measured, failures, skipPkgs } = measureGatePackages(deps, toMeasure, childEnv, line)

  // ── 判定（首见包 / 零收集转非零 → needs-human；accept 覆盖的违规视为已裁决）──
  const nowIso = new Date(deps.nowMs()).toISOString()
  const skipRegistered = new Set(snapshot._meta.skipPkgs ?? [])
  const keySet = args.accept ? new Set(args.acceptKeys ?? []) : new Set()
  let hasFail = false
  for (const pkg of toMeasure) {
    if (adjudicatePackage(pkg, measured.get(pkg), snapshot.packages[pkg], failures, skipRegistered, keySet.has(pkg), line)) hasFail = true
  }

  applyAcceptOverwrite(deps, args, snapshot, toMeasure, measured, keySet, line, nowIso)

  if (judgeAggregateCpuAxis(toMeasure, measured, snapshot, line)) hasFail = true
  if (hasFail) {
    line(`status=FAIL base=${mergeBase} 触达 ${selected.size} 包，存在超阈值/测量失败/需人工裁决条目`)
    return { exitCode: 1, lines }
  }
  line(`status=PASS base=${mergeBase} 触达 ${selected.size} 包（零收集 skip ${skipPkgs.length}，无 test script 披露 ${noScriptPkgs.length}），无超阈值增长`)
  return { exitCode: 0, lines, baseRef }
}

/**
 * G2-2 写侧意图判定（独立导出供单测锁定「PASS 才写收据」）：返回 writeReceipt 的 opts 或 null。
 * 三重条件缺一不可：门判定模式（--calibrate / --check-snapshot 是辅助指令，不是门判定）、
 * status=PASS（exit 0 是 PASS 与 SKIP 共用语义——SKIP 前置不满足没有「判定通过」可作凭证，
 * 判定依据与 quality-gates 接线同源）、baseRef 存在（收据的 merge-base 锚；SKIP 在
 * resolveGateDiff 之前返回本就无 baseRef，双保险）。wallSeconds 供收据 timing 审计字段，
 * 不参与复用判定。
 */
export function buildReceiptWriteOpts(args, status, exitCode, baseRef, wallSeconds) {
  if (args.calibrate || args.checkSnapshot) return null
  if (exitCode !== 0 || status !== 'PASS' || !baseRef) return null
  return { gate: 'test-growth', mode: 'gate', baseRef, wallSeconds }
}

/** 写 test-growth 收据（仅 main 在门 PASS 后调用）。machineClass 伪键由 gate-receipts
 *  模块自算（sysctl hw.model），不在此传。脏树（D-dirty）等 ok:false 与抛错都只 stderr
 *  一行「收据未写」，绝不影响门退出码与 status= 行——收据缺失只损失读侧复用机会，
 *  门判定权威在退出码。 */
function writePassReceipt(deps, opts) {
  try {
    const r = writeReceipt(createReceiptDeps(deps.root), opts)
    if (!r.ok) console.error(`[test-growth-gate] 收据未写（${r.reason}）`)
  } catch (e) {
    console.error(`[test-growth-gate] 收据未写（${String(e.message).split('\n')[0]}）`)
  }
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
    ensureDir: (rel) => mkdirSync(join(root, rel), { recursive: true }),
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
  const deps = createGateDeps()
  const t0 = Date.now()
  const { exitCode, lines, baseRef } = args.checkSnapshot
    ? runSnapshotCheck(deps, args)
    : args.calibrate
      ? runCalibration(deps, args)
      : runGrowthGate(deps, args)
  for (const l of lines) console.log(l)
  // G2-2 写侧：门判定最终 PASS 才写收据（读侧复用免重跑同一道门）。status 判定与
  // quality-gates 接线同源（STATUS_RE 消费 lines）；写失败只 stderr 一行，不改退出码。
  const status = STATUS_RE.exec(lines.join('\n'))?.[1] ?? null
  const receiptOpts = buildReceiptWriteOpts(args, status, exitCode, baseRef, (Date.now() - t0) / 1000)
  if (receiptOpts) writePassReceipt(deps, receiptOpts)
  process.exit(exitCode)
}

// 被 import 时不执行（vitest 消费导出函数）；直接 node 执行时进 main
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2))
}
