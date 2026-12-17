#!/usr/bin/env node
/**
 * quality-gates.mjs —— 质量门聚合出口（review-pipeline-redesign 设计 §5-U1 / §3.3 决策 4）。
 *
 * 聚合（统一出口，编排层一次调用）：
 *   1. typecheck 五处（自跑）：extensions `npx tsc --noEmit` / runtime `pnpm run typecheck` /
 *      renderer `pnpm run typecheck` / mobile-renderer `pnpm run typecheck` /
 *      extension-protocol `pnpm run typecheck`——命令与 cwd
 *      与 scripts/pr-pre-merge.sh 同款。
 *      （根 package.json 无 typecheck:extensions 等聚合 script，故按目标包实际 script 直跑。）
 *   2. coverage-gate：子进程调用 .agents/skills/pr-cr-fix/scripts/coverage-gate.py（既有实现，
 *      不移植判定逻辑）。该实体在 .agents（不入 git），缺失时报错并指明缺失路径，不静默跳过；
 *      恢复通道 = refs/skills-snapshot 备份 ref。
 *   3. 机器盲区判定（决策 4，本脚本新增的机器承接）：coverage.json 各 OK 包 files_without_lcov
 *      （= base...HEAD diff 新增但未被任何测试加载的文件）中「含可执行行」者 → FAIL。
 *      判定边界：① 豁免通道 coverage-file-exempt.json manifest（2026-11-04 起，与 coverage-gate.py 同源；旧文件头标记退役）——原描述：coverage-gate.py 的
 *      file_gate 豁免同款）同步覆盖本判定；② 可执行行口径见 hasExecutableLines——
 *      interface/type/常量/纯导出聚合等无可执行分支的文件整文件排除。
 *   4. metrics-gate：子进程调用 metrics-gate.py（在 coverage-gate 之后——它消费同 base 的
 *      coverage.json 真实覆盖率）。warn 档与 high_crap 检查目标清单按决策 4 降级为机器
 *      报告呈报（不逐条 LLM 核查），只有 fail 档影响本门判定。
 *
 * 产物目录：coverage.json / metrics.json 读取优先新根
 * `~/.agents/skill-data/pr-review/<project-slug>/`（经 scripts/skill-data-dir.mjs 解析），
 * 缺产物时回退旧 `.review/`（迁移过渡期，design.md §7 风险 2）。
 *
 * 并发互斥：同 worktree 同时只允许一个 quality-gates 整体运行（worktree 级互斥锁，
 * 根因 = 并发两次会让两个 vitest coverage 跑互删 .tmp 覆盖文件、报 ENOENT 哑 FAIL，
 * 详见 acquireGateLock 头注释）。
 *
 * base 口径两侧差异有意保留（参数化承载，设计 §5-U1）：
 *   --side dev-merge  → base = `git merge-base github/main HEAD`（fallback main）——分支增量
 *   --side pr-cr-fix  → base = main（--base 可覆盖）——累积
 *
 * 用法：node scripts/quality-gates.mjs [--side dev-merge|pr-cr-fix] [--base <ref>]
 *       [--only <组,组>] [--json] [--progress [bucket]] [--help]
 * 退出码：0 = 全绿；1 = 有 FAIL（typecheck / coverage / 盲区判定 / metrics fail 档 / test-growth）；
 *         2 = 用法/环境错误（py 实体缺失、base 无法解析、py 工具错误、test-growth 用法/环境错误）；
 *         130/143 = SIGINT/SIGTERM 中止（已转发给门子进程组，见 installGateSignalHandlers）
 *
 * 增量进度（gates-concurrency 分析 §3）：持锁后每道门的判定事件追写进
 * <TMPDIR>/taiji-quality-gates-<bucket>.progress.jsonl（与互斥锁同桶同生命周期；
 * coverage-gate.py 经 TAIJI_GATES_PROGRESS_FILE 环境变量往同一文件补包级事件）。
 * 挂死排障：node scripts/quality-gates.mjs --progress（只读渲染，不持锁不跑门）。
 * 信号转发：SIGINT/SIGTERM 转发给当前门子进程组（detached 独立进程组，整树可达）；
 * 首次转发、再次升级 SIGKILL，事件驱动无时间等待（分析 §2.3 D）。
 *
 * 门清单：1 typecheck×5 / 2 coverage-gate / 3 机器盲区 / 4 metrics-gate /
 * 5 test-suite（快速守卫测试族，scripts/test-suites.mjs 单一登记，恒跑不分 side）/
 * 6 test-growth（增长快照门，仅 --side dev-merge：L4' 测试耗时防劣化，标定口径绑本机，
 * pr-cr-fix 累积口径与 CI runner 不在标定域，test-growth-gate.mjs 承载）
 *
 * --only <组,组>：只跑指定门组（typecheck / coverage / metrics / test / test-growth；缺省全跑）。
 * 排除 coverage+metrics 时不做 py 实体检查、不解析 base（merge 阶段 1 的 pre-merge-check
 * 以 --only typecheck,test 调用——类型检查与守卫族的完整单测覆盖由阶段 2 的 PR CI 等待承担）。
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, linkSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import { homedir, tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
import { skillDataDir } from './skill-data-dir.mjs'
import { SUITES } from './test-suites.mjs'
import { STATUS_RE } from './test-growth-gate.mjs'
// G2-2 凭证协议单源
import { checkReceipt, createReceiptDeps, writeReceipt } from './gate-receipts.mjs'

const PY_REL_DIR = join('.agents', 'skills', 'pr-cr-fix', 'scripts')
const COVERAGE_PY = 'coverage-gate.py'
const METRICS_PY = 'metrics-gate.py'

// 文件级门槛豁免清单（2026-11-04 manifest 化，与 coverage-gate.py 同源）：唯一判定源 =
// scripts/coverage-file-exempt.json（file → reason 映射）；旧「文件头 2400 字符窗口 +
// coverage-file-gate-exempt: 标记正则」退役（窗口截断漏识别与 fixture 引用误豁免同源
// 消失）。清单缺失/畸形 = 无豁免（方向安全：不误豁免，按违规拦，补登记后重跑）
function loadExemptFiles(repoRoot) {
  const manifest = join(repoRoot, 'scripts', 'coverage-file-exempt.json')
  try {
    const data = JSON.parse(readFileSync(manifest, 'utf8'))
    const out = new Map()
    for (const e of Array.isArray(data.entries) ? data.entries : []) {
      if (e && typeof e.file === 'string' && typeof e.reason === 'string') out.set(e.file, e.reason)
    }
    return out
  } catch {
    return new Map()
  }
}

function usageError(msg) {
  const err = new Error(`用法错误：${msg}`)
  err.exitCode = 2
  return err
}

const ONLY_GROUPS = ['typecheck', 'coverage', 'metrics', 'test', 'test-growth']

const GATE_USAGE = `node scripts/quality-gates.mjs [--side dev-merge|pr-cr-fix] [--base <ref>] [--only ${ONLY_GROUPS.join(',')}] [--json] [--progress [bucket]] [--help]`

/** --progress：置位后可选吞 bucket（紧跟的非 flag token，16 位 hex 校验）；返回消费的 token 数。 */
function parseProgressArg(argv, i, out) {
  out.progress = true
  // 可选 bucket（锁/进度文件名中段的 16 位 hex）：只取紧跟的非 flag token——
  // `--progress --json` 这类后跟 flag 不吞，缺省 = 当前 worktree 自己的桶
  const next = argv[i + 1]
  if (next && !next.startsWith('-')) {
    out.progressBucket = next
    if (!/^[0-9a-f]{16}$/.test(out.progressBucket)) {
      throw usageError(`--progress 的 bucket 必须是 16 位 hex（锁文件名中段），得到：${out.progressBucket}`)
    }
    return 1
  }
  return 0
}

/** --side：取值校验与写入；返回消费的 token 数。 */
function parseSideArg(argv, i, out) {
  const v = argv[i + 1]
  if (v !== 'dev-merge' && v !== 'pr-cr-fix') {
    throw usageError(`--side 只接受 dev-merge | pr-cr-fix，得到：${v}`)
  }
  out.side = v
  return 1
}

/** --base：取 ref 参数；返回消费的 token 数。 */
function parseBaseArg(argv, i, out) {
  out.base = argv[i + 1]
  if (!out.base) throw usageError('--base 需要一个 ref 参数')
  return 1
}

/** --only：组名列表解析与值域校验；返回消费的 token 数。 */
function parseOnlyArg(argv, i, out) {
  const v = argv[i + 1]
  if (!v) throw usageError(`--only 需要组名列表（${ONLY_GROUPS.join(',')}，逗号分隔）`)
  const groups = v.split(',').map((x) => x.trim()).filter(Boolean)
  // 纯分隔符输入（--only ,）过滤后为空 → 全门组关闭、零 FAIL、exit 0 的「无检查即绿」
  // 形态，fail-fast 拒绝（ADR-0173 反对的输入边缘）
  if (groups.length === 0) throw usageError(`--only 至少需要一个有效组名（${ONLY_GROUPS.join(',')}）——「${v}」解析后无有效组`)
  const bad = groups.filter((g) => !ONLY_GROUPS.includes(g))
  if (bad.length > 0) throw usageError(`--only 只接受 ${ONLY_GROUPS.join(',')}，得到：${bad.join(',')}`)
  out.only = groups
  return 1
}

export function parseGateArgs(argv) {
  const out = { side: 'pr-cr-fix', base: null, json: false, only: null, help: false, progress: false, progressBucket: null }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--help') {
      out.help = true
      continue
    }
    if (a === '--progress') {
      i += parseProgressArg(argv, i, out)
      continue
    }
    if (a === '--side') {
      i += parseSideArg(argv, i, out)
      continue
    }
    if (a === '--base') {
      i += parseBaseArg(argv, i, out)
      continue
    }
    if (a === '--only') {
      i += parseOnlyArg(argv, i, out)
      continue
    }
    if (a === '--json') {
      out.json = true
      continue
    }
    throw usageError(`未知参数：${a}。用法：${GATE_USAGE}`)
  }
  return out
}

/**
 * base 口径解析（两侧差异在此落地，测试锚点）。
 * 显式 --base 恒优先；否则 pr-cr-fix 侧固定 main（累积），dev-merge 侧取 merge-base
 * github/main HEAD（分支增量；github/main 不存在的环境 fallback main）。
 */
export function resolveBase({ side, explicitBase }, git) {
  if (explicitBase) return { base: explicitBase, source: 'explicit' }
  if (side === 'pr-cr-fix') return { base: 'main', source: 'pr-cr-fix-cumulative' }
  // dev-merge：分支增量。github/main 是本仓唯一 remote 的裸共享 ref（AGENTS.md git 规范），
  // 非本仓布局（无 github/main）时退回 main；两者皆无 = 无法界定分支增量，fail-fast。
  for (const ref of ['github/main', 'main']) {
    try {
      const base = git(['merge-base', ref, 'HEAD']).trim()
      if (base) return { base, source: `dev-merge-incremental(${ref})` }
    } catch {
      // ref 不可解析 → 试下一个
    }
  }
  throw usageError(
    'dev-merge 侧 base 解析失败：github/main 与 main 均不可解析——分支增量无从界定。' +
      '恢复：确认在 worktree 内运行，或用 --base <ref> 显式指定合并基点',
  )
}

export function buildCoverageCommand(pyPath, base) {
  return ['python3', pyPath, '--base', base]
}

export function buildMetricsCommand(pyPath, base) {
  return ['python3', pyPath, '--base', base]
}

/** typecheck 五处（自跑）。命令与 cwd 与 pr-pre-merge.sh 的 typecheck 步骤同款。
 *  mobile-renderer 在列的根据：它是 renderer 的同构消费包（桥接 core 词表/类型），
 *  不在列时其类型破坏要到构建步骤才暴露（v0.10.14 轮 U4 词表改名实例）。
 *  extension-protocol 在列的根据：它是跨层契约包（system-notices 登记表等被 20+ 扩展与
 *  runtime 三层 import），`as const` 联合的类型破坏此前在任何门里都没有编译期信号。
 *  其 tsconfig 不 exclude 测试文件，故本门同时覆盖包内 .test.ts 的类型。 */
export function buildTypecheckSteps() {
  return [
    { name: 'typecheck:extensions', cmd: 'npx', args: ['tsc', '--noEmit'], cwd: 'extensions' },
    { name: 'typecheck:extension-protocol', cmd: 'pnpm', args: ['run', 'typecheck'], cwd: 'packages/extension-protocol' },
    { name: 'typecheck:runtime', cmd: 'pnpm', args: ['run', 'typecheck'], cwd: 'packages/runtime' },
    { name: 'typecheck:renderer', cmd: 'pnpm', args: ['run', 'typecheck'], cwd: 'packages/renderer' },
    { name: 'typecheck:mobile-renderer', cmd: 'pnpm', args: ['run', 'typecheck'], cwd: 'packages/mobile-renderer' },
  ]
}

/**
 * 可执行行口径（决策 4 判定边界②）：非空非注释的语句行；
 * interface/type/常量/纯导出聚合等无可执行分支的文件整文件排除。
 *
 * 取向：宁可误 FAIL（保守）不可漏 FAIL——误 FAIL 的出口是豁免标记，漏 FAIL 复活机器盲区。
 * 形态清单外的行（function/class/enum/控制流/未识别）一律视为可执行。
 * .vue 含 template 渲染行为范围，不做整文件排除（豁免标记通道仍可用）。
 */
export function hasExecutableLines(content, filePath) {
  if (filePath.endsWith('.vue')) return true
  // 逐字符状态机：剥注释（行/块）并抹掉字符串字面量——字符串内的 // 与括号不参与判定。
  // 模板串内 ${} 表达式一并抹掉——已知漏 FAIL 边界（有意取舍，不做完整 JS 词法）：
  // 唯一执行语义为模板插值的 const（export const V = `x${f()}`）判 false；正则字面量内
  // 的 { 计入深度可能吞掉同文件后续行判定。此两形态靠 audit 细网 / 评审兜底，不视为门禁缺陷。
  const lines = stripCommentsAndStrings(content).split('\n')
  let i = 0
  while (i < lines.length) {
    const t = lines[i].trim()
    if (!t) { i++; continue }
    if (/^export\s*[{*]/.test(t) || /^declare\b/.test(t)) { i++; continue } // 纯导出聚合 / declare
    if (/^import\b/.test(t)) {
      // bare side-effect import（import './x'）有执行语义 → 可执行；其余 import 排除
      if (/^import\s*['"]/.test(t)) return true
      i++; continue
    }
    if (/^(export\s+)?(type|interface)\b/.test(t)) { i = skipBalanced(lines, i); continue }
    if (/^(export\s+)?(const|let|var)\b/.test(t)) {
      const end = skipBalanced(lines, i)
      if (looksExecutable(lines.slice(i, end).join('\n'))) return true
      i = end; continue
    }
    return true // function/class/enum/表达式/未识别形态 → 可执行（保守）
  }
  return false
}

function stripCommentsAndStrings(content) {
  let out = ''
  let state = 'code' // code | line | block | sq | dq | tpl
  let i = 0
  while (i < content.length) {
    const step = stripStep(state, content[i], content[i + 1])
    out += step.text
    state = step.state
    i += step.advance
  }
  return out
}

/** [stripCommentsAndStrings 拆分] code 态单步转移（注释开 / 引号开 / 原样透出）。 */
function stripCodeStep(c, d) {
  if (c === '/' && d === '/') return { state: 'line', advance: 2, text: '  ' }
  if (c === '/' && d === '*') return { state: 'block', advance: 2, text: '  ' }
  if (c === "'") return { state: 'sq', advance: 1, text: c }
  if (c === '"') return { state: 'dq', advance: 1, text: c }
  if (c === '`') return { state: 'tpl', advance: 1, text: c }
  return { state: 'code', advance: 1, text: c }
}

/**
 * [stripCommentsAndStrings 拆分] 状态机单步转移：返回 { state, advance, text }
 * （advance = 本步消耗字符数 ≥1，text = 本步追加输出——注释与字符串字面量内容抹成
 * 空格、保留边界引号与换行，转义跳过下一字符）。逐分支与拆分前实现同构。
 */
function stripStep(state, c, d) {
  if (state === 'code') return stripCodeStep(c, d)
  if (state === 'line') {
    return c === '\n'
      ? { state: 'code', advance: 1, text: '\n' }
      : { state: 'line', advance: 1, text: ' ' }
  }
  if (state === 'block') {
    if (c === '*' && d === '/') return { state: 'code', advance: 2, text: '  ' }
    return { state: 'block', advance: 1, text: c === '\n' ? '\n' : ' ' }
  }
  // 字符串态（sq/dq/tpl）：转义跳过；结束引号回 code
  if (c === '\\') return { state, advance: 2, text: '  ' }
  const closing = state === 'sq' ? "'" : state === 'dq' ? '"' : '`'
  if (c === closing) return { state: 'code', advance: 1, text: c }
  return { state, advance: 1, text: c === '\n' ? '\n' : ' ' }
}

/** 从 lines[i] 起消费一个完整语句/声明（括号深度归零且见行尾），返回下一行下标。 */
function skipBalanced(lines, start) {
  let depth = 0
  let started = false
  for (let i = start; i < lines.length; i++) {
    for (const ch of lines[i]) {
      if ('([{'.includes(ch)) { depth++; started = true }
      else if (')]}'.includes(ch)) { depth-- }
    }
    const ended = started && depth <= 0
    if (ended) return i + 1
    // 单行即结束（无括号开启的声明行，如 let x = 1）也到此为止
    if (!started && /;\s*$/.test(lines[i])) return i + 1
  }
  return lines.length
}

/** 常量/变量声明体内是否出现执行形态（调用 / new / await / 箭头 / 函数·类定义等）。 */
function looksExecutable(body) {
  return /(=>|\bnew\b|\bawait\b|\byield\b|\basync\b|\bfunction\b|\bclass\b|\bthrow\b|\breturn\b|\bif\b|\bfor\b|\bwhile\b|\bswitch\b|\btry\b|[\w$)\]]\s*\()/.test(body)
}

/**
 * 机器盲区判定（决策 4）。输入 = coverage-gate.py 产出的 report（coverage.json，读取
 * 优先新 pr-review 目录、回退旧 `.review/`——见 createDefaultDeps 的 readReviewJson），
 * 其中每个 OK 包的 files_without_lcov = 「base...HEAD diff 新增且无 lcov 记录」清单的
 * 截断前 10 条（py no_lcov[:10]）——单轮呈报不全；FAIL 判定不受影响（列表内 ≥1 即 FAIL），
 * 已修文件重跑 gates 后新条目顶上，fixer 迭代收敛补全。「diff 新增」语义由 py 的 diff
 * 口径构造性保证，此处不再重算 diff。
 * readHead(fileRel) 返回文件头文本或 null（读不到按无豁免处理）。exemptFiles = 豁免清单
 * Map（调用方装载 scripts/coverage-file-exempt.json 传入，见 runBlindspotGate；测试可
 * 注入临时清单）。
 */
export function judgeNoLcov(report, readHead, exemptFiles = new Map()) {
  const violations = []
  const exempt = []
  const packages = (report && report.packages) || {}
  for (const [pkg, entry] of Object.entries(packages)) {
    if (entry.status !== 'OK') continue
    for (const file of entry.files_without_lcov || []) {
      // 豁免判定 = manifest 集合判定（scripts/coverage-file-exempt.json，与 coverage-gate.py
      // 同源）；可执行行判定 = 全文（readHead(chars=Infinity)），读不到全文时退回窗口（短文件即全文）
      const reason = exemptFiles.get(file)
      if (reason !== undefined) {
        exempt.push({ file, package: pkg, reason })
        continue
      }
      const head = readHead(file)
      const full = (head !== null && readHead(file, Infinity)) || head
      if (full !== null && !hasExecutableLines(full, file)) continue // 纯类型/常量/聚合类，整文件排除
      violations.push({
        file,
        package: pkg,
        reason: 'diff 新增且含可执行行，但无 lcov 记录（未被任何测试加载）',
        fix: '补测试加载该文件；确属单测结构性不可达面（组合根装配接线、跨环境分支等）时在 scripts/coverage-file-exempt.json 登记该文件与理由（manifest 是唯一豁免判定源，文件头旧标记注释已退役）',
      })
    }
  }
  return { violations, exempt }
}

/**
 * 门禁子进程 PATH 自举（node 版本管理器环境兜底）。quality-gates 常被非交互宿主
 * （workflow / 编辑器任务面板）spawn，其 PATH 可能缺 nvm/volta 等版本管理器的 bin
 * 目录——pnpm/npx/fallow 全部 spawn ENOENT，typecheck 五门 + coverage/metrics
 * 门齐挂（2026-10-12 dev-merge gates round 2 实例）。自举依据：本脚本能跑起来 =
 * process.execPath 的 node 一定存在，其 symlink 解析后的真实 bin 目录（nvm 形态）
 * 就是全套 node 工具链所在；另补 pnpm 官方默认安装位。
 * 追加（不前置）到现有 PATH 尾部——调用方显式配置的工具链恒优先，自举只兜底缺漏。
 */
/**
 * 宿主专属通道变量（gate 子进程必剥）。键集单一登记 = test-guard/host-strip-env-keys.json
 * （与 test-guard/env-purity.ts 的 HOST_IDENTITY_ENV_KEYS 同表消费；两表曾只靠注释人工
 * 同步且键集已分叉过一轮——TAIJI_AGENT_SUBAGENT 只在 env-purity 侧）。机器对账 =
 * node scripts/check-host-strip-env-keys-sync.mjs（登记表 ↔ 本表 ↔ env-purity 三方
 * 字面量 grep 对账，pre-commit 触发式 + CI scripts guards 覆盖）；新增宿主注入变量 =
 * 登记表与本表同批补，漏改任一处必红。
 *
 * 键症状：TAIJI_PI_HOLDER_SOCKET 是 taiji 桌面宿主注入的 pi holder 通道标记，单测的
 * holderMode() 判定读到它会走宿主路径（2026-12-08 dev-merge-gates 连续三轮 gates 假红
 * 的根因——workflow agent 继承宿主 env，而手工会话一直靠 env -u 绕行）；
 * TAIJI_AGENT_SUBAGENT 是统一嵌套标记，泄漏时 isSubagentProcess / SDK nesting-guard
 * 把 gate 子进程误判为引擎子代理（装配断言整面假红）；TAIJI_AGENT_PI_EXECUTABLE 是
 * runtime 注入引擎 launch env 的锚定 pi 可执行文件（SDK L0 键），泄漏时 pi-subagent-cli
 * 的 getPiInvocation 分支 0 把测试的 fake pi / node 入口形态改判为锚定 binary，
 * coverage-gate 内 run-spawn / spawn-runner / protocol-bin-e2e 真 spawn 用例整面假红
 * （2026-12-15 打包态 TaiJi 会话内跑 gates 实证 18 例）。gate 是仓库内封闭执行体，剥离后
 * 行为与无宿主环境一致。
 */
const HOST_ONLY_ENV_KEYS = ['TAIJI_AGENT_SUBAGENT', 'TAIJI_PI_HOLDER_SOCKET', 'TAIJI_AGENT_PI_EXECUTABLE']

export function buildGateEnv(baseEnv = process.env) {
  const existing = splitPath(baseEnv.PATH)
  const extra = candidateToolBinDirs(baseEnv).filter((dir) => isDirectory(dir) && !existing.includes(dir))
  const env = { ...baseEnv, PATH: [...existing, ...extra].join(delimiter) }
  for (const key of HOST_ONLY_ENV_KEYS) delete env[key]
  return env
}

function splitPath(pathValue) {
  return String(pathValue || '').split(delimiter).filter(Boolean)
}

/** node 工具链候选目录（按命中可靠性排序；存在性过滤在 buildGateEnv 统一做）。 */
function candidateToolBinDirs(baseEnv) {
  const candidates = []
  // execPath 未解析形态（homebrew shim 目录等，已在 PATH 时被去重过滤）
  candidates.push(dirname(process.execPath))
  try {
    // symlink 解析后的真实 node 所在 bin 目录（nvm/volta 形态，pnpm/npm/npx/corepack 同目录）
    candidates.push(dirname(realpathSync(process.execPath)))
  } catch {
    // node 实体被移除等边缘情形：跳过该候选
  }
  if (baseEnv.PNPM_HOME) candidates.push(String(baseEnv.PNPM_HOME))
  candidates.push(join(homedir(), 'Library', 'pnpm')) // pnpm 官方 mac 安装位
  candidates.push(join(homedir(), '.local', 'share', 'pnpm')) // pnpm 官方 linux 安装位
  return candidates
}

function isDirectory(dir) {
  try {
    return statSync(dir).isDirectory()
  } catch {
    return false
  }
}

// ── worktree 级互斥锁（并发 quality-gates 串行化）──────────────────────────
// 根因（2026-10-21 dev-merge-gates 双发实例）：同一 worktree 同时跑两个
// quality-gates 时，两个 coverage-gate.py 各起一个 `vitest run --coverage`，
// 共用同一 reportsDirectory（packages/*/coverage）。后启动方的 clean() 会
// rm -rf 整个 reportsDirectory 再重建，把先启动方 worker 已写出的 .tmp 覆盖
// 文件删掉 → 先启动方 readCoverageFiles 读 ENOENT 崩溃，coverage-gate 报
// 「测试失败（exit=1）」的哑 FAIL（vitest 的 normalizeCoverageFileError 对此
// 形态有明示：不要同时跑多个共用 reportsDirectory 的 vitest）。
// 修法按 ADR-0122 ⑥（竞态用顺序契约消解，不用宽限窗/重试兜底）：同 worktree
// 互斥，第二个进程等第一个整体跑完再跑。锁文件落系统临时目录、按 root 路径
// 哈希分 worktree 桶——不污染工作区（发起前脏区预检看不到它），跨 worktree
// 天然隔离（各自 coverage 目录独立，无需互斥）。
//
// 锁内容与回收判定（二轮加固，登记 dmg-r1-1 / dmg-r1-2 / pid 复用披露项）：
// - 建锁原子：pid + 进程启动时间先写临时文件，再 link() 为锁文件——内容先于
//   可见性完整，锁文件结构上不可能为空（旧实现「建文件→写 pid」两步间崩溃
//   留下的空锁「永不回收」状态被消除而非检测）。
// - 持锁身份 = pid + 启动时间双因子：pid 复用（崩溃后 pid 被无关进程接走）时
//   纯存活探测定恒真、锁永不回收；启动时间不匹配 → 判非原持锁方偷锁。启动
//   时间是确定性同步查询（ADR-0122 ⑤）：linux /proc/<pid>/stat、macOS
//   `ps -o lstart=`（LC_ALL=C 稳定格式），只做同源字符串相等比对，不解析日期。
// - 无主回收三通道：pid 已死 / 启动时间不匹配 / 内容空或损坏（旧实现崩溃
//   残留）。旧格式锁（纯 pid 数字）降级为纯 pid 存活语义——过渡期不误偷仍
//   活着的旧版持锁方；启动时间读不到（平台不支持 / ps 失败）同样降级不偷。
/** 桶键：root 经 realpath 规范化后取哈希前 16 位——锁与进度产物同桶同源（分析 §3.3 落点 (a)）。 */
function gateBucket(root) {
  let canonical = root
  try {
    canonical = realpathSync(root)
  } catch {
    // root 不存在（测试注入的假路径）→ 用原值，哈希仍确定
  }
  return createHash('sha256').update(canonical).digest('hex').slice(0, 16)
}

/** 锁路径：root 对应桶，落 tmpdir（每用户独立）。 */
export function gateLockPath(root) {
  return join(tmpdir(), `taiji-quality-gates-${gateBucket(root)}.lock`)
}

/** 进度产物路径：与锁同桶同生命周期——一次持锁运行的流水与锁是同一事实的两面（分析 §3.3）。 */
export function gateProgressPath(root) {
  return join(tmpdir(), `taiji-quality-gates-${gateBucket(root)}.progress.jsonl`)
}

/** pid 存活判定：kill(pid, 0) 不发信号只探存在；EPERM = 存在但无权发信号，仍算存活。 */
function pidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (e) {
    return e.code === 'EPERM'
  }
}

/**
 * 进程启动时间（持锁身份第二因子）：linux 读 /proc/<pid>/stat 第 22 字段（自
 * boot 的时钟滴答数），macOS 经 `ps -p <pid> -o lstart=`（LC_ALL=C 固定英文
 * 格式）。返回带平台前缀的字符串——只做同源相等比对（当前值 vs 锁内记录值），
 * 绝不跨平台比对或解析日期。读不到（进程不存在 / 平台不支持 / ps 失败）返回
 * null，调用方降级为纯 pid 存活语义。
 */
export function captureProcessStartTime(pid) {
  if (process.platform === 'linux') return captureStartTimeLinux(pid)
  if (process.platform === 'darwin') return captureStartTimeDarwin(pid)
  return null
}

/** [captureProcessStartTime 拆分] linux：/proc/<pid>/stat 第 22 字段（comm 可含空格与括号，最后一个 ')' 之后起算）。 */
function captureStartTimeLinux(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf-8')
    // starttime 是剩余部分的第 20 个 token（下标 19）
    const fields = stat.slice(stat.lastIndexOf(')') + 1).trim().split(/\s+/)
    return fields[19] ? `linux:${fields[19]}` : null
  } catch {
    return null
  }
}

/** [captureProcessStartTime 拆分] darwin：ps -o lstart=（LC_ALL=C 稳定格式），status 0 且输出非空才算读到。 */
function captureStartTimeDarwin(pid) {
  const r = spawnSync('ps', ['-p', String(pid), '-o', 'lstart='], {
    encoding: 'utf-8',
    env: { ...process.env, LC_ALL: 'C' },
  })
  const out = (r.stdout ?? '').trim()
  return r.status === 0 && out ? `darwin:${out}` : null
}

/** 锁 pid 合法形态守卫：正整数。 */
function isLockPid(value) {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
}

/** 锁记录是否为对象形态（新格式 { pid, started }；null / 数组均非）。 */
function isLockRecord(value) {
  return value !== null && typeof value === 'object'
}

/** [readLockInfo 拆分] 新格式锁记录 → 持锁身份；started 非字符串降级 null（纯 pid 存活语义）。 */
function parseRecordLock(parsed) {
  return { pid: parsed.pid, started: typeof parsed.started === 'string' ? parsed.started : null }
}

/**
 * 读锁内容 → 持锁身份 { pid, started }。空/非 JSON 文件（旧实现「建文件→写
 * pid」两步间崩溃的残留——新实现结构上不产生）返回 null = 无主可偷；旧格式
 * （纯 pid 数字）解析为 started 缺失，降级纯 pid 存活语义。
 */
function readLockInfo(lockPath) {
  let raw
  try {
    raw = readFileSync(lockPath, 'utf-8')
  } catch {
    return null
  }
  return parseLockPayload(raw)
}

/** [readLockInfo 拆分] 锁内容解析：读失败 = 无主；解析归一委托 parseLockIdentity。 */
function parseLockPayload(raw) {
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch {
    return null // 空文件 / 非 JSON → 旧实现崩溃残留，无主
  }
  return parseLockIdentity(parsed)
}

/** [parseLockPayload 拆分] 旧格式（纯 pid 数字）与新格式（{ pid, started } 对象）统一归一为持锁身份；其余形态 = 无主可偷。 */
function parseLockIdentity(parsed) {
  if (typeof parsed === 'number') return { pid: parsed, started: null }
  if (isLockRecord(parsed) && isLockPid(parsed.pid)) return parseRecordLock(parsed)
  return null
}

/**
 * 获取 worktree 级互斥锁，返回 release 函数（幂等，重复调用安全）。
 * 无主回收走确定性事实判定（ADR-0122 ⑤）：持锁 pid 已死 / pid 复用（启动时间
 * 不匹配）/ 锁内容残留（空、损坏）→ 偷锁，不用时间启发判陈旧。
 * 无锁等待（时间机制删除裁决：2h 等待窗退役）——锁被活持锁方占用时单次无主判定
 * 后直接抛冲突错误（调用方转 exit 2 环境错误并附恢复动作）。
 */
export function acquireGateLock(lockPath) {
  const release = tryCreateLock(lockPath)
  if (release) return release
  if (stealStaleLock(lockPath)) {
    const releaseAfterSteal = tryCreateLock(lockPath)
    if (releaseAfterSteal) return releaseAfterSteal
  }
  throw new Error(lockConflictMessage(lockPath))
}

/**
 * 原子占锁：pid + 启动时间先写临时文件，再 link() 为锁文件——内容先于可见性
 * 完整，锁文件不可能为空。link EEXIST = 已被占（返回 null，非 EEXIST 错误上
 * 抛）；临时文件无论成败都清（link 成功后删的只是临时名，锁本体不受影响）。
 */
function tryCreateLock(lockPath) {
  const tmpPath = `${lockPath}.${process.pid}.tmp`
  try {
    writeFileSync(tmpPath, JSON.stringify({ pid: process.pid, started: captureProcessStartTime(process.pid) }))
    try {
      linkSync(tmpPath, lockPath)
    } catch (e) {
      if (e.code !== 'EEXIST') throw e
      return null
    }
    return makeRelease(lockPath)
  } finally {
    try {
      unlinkSync(tmpPath)
    } catch {
      // 临时文件已不存在（写失败前未建 / 已清理）——无残留可清
    }
  }
}

/** release 闭包：幂等删锁（重复调用安全；锁已被他方删除时静默）。 */
function makeRelease(lockPath) {
  let released = false
  return () => {
    if (released) return
    released = true
    try {
      unlinkSync(lockPath)
    } catch {
      // 锁文件已不存在（他方偷锁清理）→ 无主可释放
    }
  }
}

/** 无主判定：锁内容缺失 / 持锁 pid 已死 / pid 复用（启动时间不符）任一命中 = 可偷。 */
function isLockOrphaned(lockPath) {
  const info = readLockInfo(lockPath)
  return info === null || !pidAlive(info.pid) || lockHolderReplaced(info)
}

/**
 * 无主锁回收：无主（三通道判定见 isLockOrphaned）→ 删锁返回 true；pid 活且身份
 * 核实一致 / 身份不可核实（旧格式、平台不支持）→ 不偷返回 false。
 */
function stealStaleLock(lockPath) {
  if (!isLockOrphaned(lockPath)) return false
  try {
    unlinkSync(lockPath)
  } catch {
    // 偷锁竞争落败（他方先删/先建）→ 由外层循环下一轮重试
  }
  return true
}

/** pid 复用判定：锁内记录了启动时间且当前该 pid 的启动时间与之不符 → 已被无关进程复用（读不到 = 无法核实，降级不偷）。 */
function lockHolderReplaced(info) {
  if (!info.started) return false
  const current = captureProcessStartTime(info.pid)
  return current !== null && current !== info.started
}

/**
 * 锁冲突报错文案：锁被活持锁方占用（偷锁三通道都未命中——pid 存活且身份成立或
 * 不可核实），指引统一为 ps 核对——真在跑（quality-gates 互斥串行化）等它结束后重跑，
 * 无 quality-gates 在跑（pid 复用残留 / 身份不可核实）删锁重跑。不给 kill 指引：
 * pid 复用场景下被复用的 pid 属无关进程，盲目 kill 会误伤。
 */
function lockConflictMessage(lockPath) {
  const info = readLockInfo(lockPath)
  return (
    `quality-gates 互斥锁冲突：${lockPath} ` +
    `被进程 ${info?.pid ?? '未知'} 持有且未释放。` +
    `恢复：ps aux | grep quality-gates.mjs 核对——确在跑则等其结束后重跑（持锁方进度可看：node scripts/quality-gates.mjs --progress）；` +
    `无 quality-gates 在跑（pid 复用 / 异常残留）则手动删除 ${lockPath} 后重跑`
  )
}

// ── 通道 3：gates 增量进度落盘（gates-concurrency 分析 §3）──────────────────
// 三层缓冲（vitest→py capture_output / py print→Node 管道 / Node→调用方结尾一次
// console.log）叠加导致跑十分钟零输出，观察者只能数进程。进度文件是这次持锁运行
// 的流水（JSONL 只追加），与锁同桶同生同灭；它是排障证据不是判定输入——任何
// 写入/清理故障都不得影响门禁结果。

/** 按龄清理阈值：只作用于其他桶的残留，误删后果只是少一份历史进度（分析 §3.5）。 */
const GATE_ARTIFACT_STALE_MS = 24 * 60 * 60 * 1000
const GATE_ARTIFACT_RE = /^taiji-quality-gates-([0-9a-f]{16})\.(lock|progress\.jsonl)$/

/**
 * 进度事件写入器：JSONL 一行一事件，只追加不截断（appendFileSync 走 O_APPEND，
 * 单行远小于一个文件系统块，多写者（本脚本 + coverage-gate.py 子进程）不串行拆
 * 行，分析 §3.3 并发安全节）。seq 为写者内单调计数，pid 标来源；文件内行序即
 * 追写时序，读方无需重排。写失败静默：进度缺失可接受，门禁判定零依赖。
 */
export function createProgressWriter(progressPath) {
  let seq = 0
  return {
    path: progressPath,
    append(event, fields = {}) {
      seq += 1
      try {
        appendFileSync(progressPath, JSON.stringify({ seq, ts: new Date().toISOString(), event, pid: process.pid, ...fields }) + '\n')
      } catch {
        // 磁盘满 / 权限 / 文件被外部删——进度缺失可接受，门禁判定零依赖
      }
    },
  }
}

/**
 * 持锁成功后的进度产物初始化（事件驱动，无任何定时器）：
 * ① 截断自己桶的旧 progress——持锁成功这一事实保证此刻没有第二个写者，上一轮
 *    已结束或已无主（分析 §3.3 清理路径 1）；
 * ② 按龄（>24h）清理其他桶的残留（ADR-0190 白名单③「残留文件/日志按龄清理」）：
 *    progress 残留清前核对其锁无活持锁方（那次运行还在写时不删）；lock 残留只在
 *    无主（isLockOrphaned：持锁方已死/内容损坏）时删——活持锁方的锁哪怕超龄也不
 *    删，删活锁会打开互斥窗口（两个 coverage 互删覆盖文件正是本锁存在的根因，
 *    见 acquireGateLock 头注释）。
 * 全部步骤尽力而为：清理/截断故障不阻断门禁。
 * @param scanDir 默认 tmpdir（生产）；单测注入私有目录防误扫真实运行桶的产物。
 */
export function initGateProgress(root, { now = Date.now(), scanDir = tmpdir() } = {}) {
  const progressPath = gateProgressPath(root)
  const ownBucket = gateBucket(root)
  try {
    writeFileSync(progressPath, '')
  } catch {
    // 截断失败 → 后续 append 同样失败并静默，门禁不受影响
  }
  try {
    for (const name of readdirSync(scanDir)) {
      const m = GATE_ARTIFACT_RE.exec(name)
      if (!m || m[1] === ownBucket) continue // 自己桶：锁在手、progress 刚截断，不清
      const p = join(scanDir, name)
      let age
      try {
        age = now - statSync(p).mtimeMs
      } catch {
        continue // 已被并发方删掉 → 无需清理
      }
      if (age <= GATE_ARTIFACT_STALE_MS) continue
      if (m[2] === 'lock' && !isLockOrphaned(p)) continue // 活持锁方的锁超龄也不删——删活锁会打开互斥窗口
      if (m[2] === 'progress.jsonl') {
        const bucketLock = join(scanDir, `taiji-quality-gates-${m[1]}.lock`)
        if (existsSync(bucketLock) && !isLockOrphaned(bucketLock)) continue
      }
      try {
        unlinkSync(p)
      } catch {
        // 竞争落败（他方先删/先建）→ 尽力而为，下轮运行再清
      }
    }
  } catch {
    // scanDir 不可读（权限等）→ 清理是尽力而为
  }
  return progressPath
}

// ── 门子进程异步执行与信号转发（gates-concurrency 分析 §2.3 D）───────────
// spawnSync 的同步等待阻塞事件循环，SIGINT/SIGTERM 的 JS 处理器（libuv 信号管道）
// 在子进程退出前无法运行——「转发给当前子树」无从发生，停止信号只能杀死本进程、
// 整棵子树（python → npx → vitest → worker）原样留下（2026-12-11 三轮挂死排障
// 现场形态）。改异步 spawn + detached：每道门的子树 setsid 成独立进程组，处理器
// 对组转发（kill(-pgid)）即整树可达；vitest 收到信号会按自己的协议取消运行并清
// worker，对不回应的挂死形态由人再次发信号升级（见 installGateSignalHandlers）。

/** 当前在跑的门子进程集合：spawn 入册、close/error 出册。detached 子进程 pgid == pid。 */
export function createChildTracker() {
  const children = new Set()
  let doneCallback = null
  return {
    add: (c) => children.add(c),
    remove: (c) => {
      children.delete(c)
      doneCallback?.()
    },
    /** 注册「全部子进程退出」观察者（信号中止路径等待收尾用）。 */
    onDone: (fn) => {
      doneCallback = fn
    },
    pgids: () => [...children].map((c) => c.pid).filter((p) => typeof p === 'number'),
    size: () => children.size,
  }
}

/**
 * [deps.exec / deps.runPython 共用] 异步门子进程，返回 spawnSync 同构结果
 * （{ status, stdout, stderr, error?, signal? }）——各门函数的判定代码零改动。
 * detached: true 让子树成为独立进程组（信号整树转发的载体，见上段头注释）；
 * stdin 'ignore'（/dev/null EOF）：门子进程全部非交互，与 spawnSync 空管道等效，
 * 且防 npx 安装确认之类的 stdin 等待挂住。stdout/stderr 仍整段收集（与 spawnSync
 * 同口径）——增量可见性由进度文件承载，流式输出是分析 §3.4 的后续项不在本次范围。
 * isAborted() 为真时不 spawn 直接短路（信号中止后不再开新子进程），以 status null
 * + error 的「无法执行」形态返回——门函数按既有哑 FAIL 防线路径记恢复线索。
 */
export function execGateChild(cmd, args, { cwd, env }, tracker = null, isAborted = null) {
  return new Promise((resolve) => {
    if (isAborted?.()) {
      resolve({ status: null, stdout: '', stderr: '', error: new Error('已中止（收到 SIGINT/SIGTERM），不再启动新的门子进程') })
      return
    }
    let child
    try {
      child = spawn(cmd, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (e) {
      resolve({ status: null, stdout: '', stderr: '', error: e })
      return
    }
    tracker?.add(child)
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (d) => { stdout += d })
    child.stderr?.on('data', (d) => { stderr += d })
    child.on('error', (e) => {
      tracker?.remove(child)
      // spawnSync 同构：无法执行 = status null + error（门函数据此报恢复动作而非哑 FAIL）
      resolve({ status: null, stdout, stderr, error: e })
    })
    child.on('close', (code, signal) => {
      tracker?.remove(child)
      // spawnSync 同构：被信号终结 status 为 null（signal 带出供归因）
      resolve({ status: signal ? null : code, stdout, stderr, signal })
    })
  })
}

const GATE_FORWARD_SIGNALS = ['SIGINT', 'SIGTERM']
const GATE_SIGNAL_EXIT_CODES = { SIGINT: 130, SIGTERM: 143 }

/**
 * CLI 入口专用（仅 main 调用；import 方与单测不受影响）：SIGINT/SIGTERM →
 * ① 落 gates-finished aborted 事件（进度文件的「被人停掉」终态行）；
 * ② 释放 worktree 互斥锁（分析 §2.3 D：锁在信号处理器里释放，不留给 finally）；
 * ③ 向当前门子进程组转发信号：首次转发收到的信号本身（给 vitest 一次按自己协议
 *    优雅取消的机会），再次收到托管信号升级 SIGKILL——用户已明确要停，事件驱动
 *    无时间等待（与 dev-instance.mjs 的「首次转发、再次升级」同款）。
 * 转发后不立刻退：等 tracked 子进程 close 事件收尾退出（事件等待，非时间等待）；
 * 门间隙收到信号（无在跑子进程）直接退。bridge 是 main 与 runGates 间的中止状态
 * 载体（aborted → deps.exec 停开新子进程并跳过补写终态行；exitCode → main 退出码）。
 * register/kill/exit 可注入：单测不触真实信号、不真退进程。
 */
export function installGateSignalHandlers({ tracker, bridge, register = (sig, fn) => process.on(sig, fn), kill = (pid, sig) => process.kill(pid, sig), exit = (code) => process.exit(code) }) {
  let forwarded = false
  const onSignal = (sig) => {
    const escalate = forwarded
    forwarded = true
    const forward = escalate ? 'SIGKILL' : sig
    const pgids = tracker.pgids()
    for (const pgid of pgids) {
      try {
        kill(-pgid, forward)
      } catch {
        // 组已不存在（子树已自行退出）——等 close 事件收尾
      }
    }
    bridge.aborted = true
    bridge.exitCode = GATE_SIGNAL_EXIT_CODES[sig] ?? 128
    try {
      bridge.appendEvent?.('gates-finished', { verdict: 'aborted', signal: sig, forward: escalate ? 'SIGKILL' : sig })
    } catch {
      // 终态行写失败不影响停止流程
    }
    try {
      bridge.release?.()
    } catch {
      // 锁已不存在（他方清理）→ 幂等
    }
    if (pgids.length === 0) {
      exit(bridge.exitCode)
      return
    }
    // 有在跑子进程：等全部 close（下方 onDone 钩子）再退
  }
  tracker.onDone(() => {
    if (forwarded && tracker.size() === 0) exit(bridge.exitCode ?? 128)
  })
  for (const sig of GATE_FORWARD_SIGNALS) register(sig, onSignal)
}

/**
 * --progress 只读渲染：JSONL 进度流水 → 人读文本（不持锁、不跑门，分析 §3.3
 * 机器读通道）。判定语义零依赖——本函数只为排障：最后一行的 event 与 ts 直接给
 * 出停在何处；挂死判定归人（末条之后长时间无新事件 + ps 中对应 pid 仍在 = 挂死
 * 嫌疑，手动停止整树后重跑），本函数不判死（ADR-0190）。
 */
export function renderProgress(progressPath, now = Date.now()) {
  const head = `[quality-gates] 进度文件：${progressPath}`
  let raw
  try {
    raw = readFileSync(progressPath, 'utf-8')
  } catch {
    return `${head}\n[quality-gates] 无进度文件——该桶没有进行中或残留的 quality-gates 运行`
  }
  const events = []
  let garbledTail = false
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    try {
      events.push(JSON.parse(line))
    } catch {
      garbledTail = true // 中途被杀的残行——写入中断的痕迹，跳过但出声
    }
  }
  if (events.length === 0) return `${head}\n[quality-gates] 文件为空（运行刚启动或上一轮刚截断）`
  const last = events[events.length - 1]
  const ageSec = Math.max(0, Math.round((now - Date.parse(last.ts)) / 1000))
  const out = [head, `[quality-gates] ${events.length} 条事件（首条 ${events[0].ts}，末条 ${last.ts}，距今 ${ageSec}s）`]
  for (const e of events) {
    const fields = Object.entries(e)
      .filter(([k]) => !['seq', 'ts', 'event', 'pid'].includes(k))
      .map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : String(v)}`)
      .join(' ')
    out.push(`[quality-gates]   #${e.seq} ${e.ts} ${e.event} ${fields} (pid=${e.pid})`)
  }
  if (garbledTail) out.push('[quality-gates] 注意：末尾存在不完整行——写入中途进程被杀，按已有事件读')
  out.push('[quality-gates] 停在何处看末条事件；末条之后长时间无新事件且 ps 中 pid 仍在 = 挂死嫌疑，手动停止整树后重跑')
  return out.join('\n')
}

/** 组装真实依赖（测试注入点：runGates 的全部 IO 经 deps）。 */
export function createDefaultDeps(cwd = process.cwd(), { childTracker = null, isAborted = null } = {}) {
  const root = execFileSync('git', ['rev-parse', '--show-toplevel'], {
    cwd, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
  // 产物目录迁移过渡期（design.md §7 风险 2）：coverage.json / metrics.json 读取
  // 优先新 pr-review 目录（skill-data-dir.mjs 单一解析出口），缺产物时回退旧 `.review/`
  // （向后兼容在途分支与 py 写方降级只写旧目录的情形）。回退是设计内合法路径。
  let reviewDir = null
  try {
    reviewDir = skillDataDir('pr-review', root)
  } catch {
    // realpath 失败（root 异常）→ 保持 null，读取全部走旧目录回退
  }
  // 门禁子进程统一用自举后的 env：typecheck 的 pnpm/npx 直接受益；coverage-gate.py /
  // metrics-gate.py 以 {**os.environ} 继承本 env，其内部的 npx vitest / fallow 同样受益
  const gateEnv = buildGateEnv()
  // 通道 3：进度文件路径与锁同桶（单一来源 gateProgressPath），经环境变量传给 py 门
  // （coverage-gate.py 消费，分析 §3.3 传参设计）；typecheck/test 门不消费该变量，无副作用
  const progressPath = gateProgressPath(root)
  gateEnv.TAIJI_GATES_PROGRESS_FILE = progressPath
  return {
    root,
    reviewDir,
    progressPath,
    git: (args) => execFileSync('git', args, { cwd: root, encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] }),
    // 门子进程异步执行 + detached 独立进程组：信号整树转发的载体（见 execGateChild 头注释）
    exec: (cmd, args, relCwd) => execGateChild(cmd, args, { cwd: join(root, relCwd), env: gateEnv }, childTracker, isAborted),
    runPython: (args) => execGateChild(args[0], args.slice(1), { cwd: root, env: gateEnv }, childTracker, isAborted),
    exists: (rel) => existsSync(join(root, rel)),
    readJson: (rel) => {
      try {
        return JSON.parse(readFileSync(join(root, rel), 'utf-8'))
      } catch {
        return null
      }
    },
    readReviewJson: (name) => {
      if (reviewDir) {
        try {
          return JSON.parse(readFileSync(join(reviewDir, name), 'utf-8'))
        } catch {
          // 新目录缺产物 → 回退旧目录
        }
      }
      try {
        return JSON.parse(readFileSync(join(root, '.review', name), 'utf-8'))
      } catch {
        return null
      }
    },
    readHead: (rel, chars = 2400) => { // 字符窗口仅用于可执行行判定的退回读（豁免判定已 manifest 化，不再依赖头窗口）
      const p = join(root, rel)
      if (!existsSync(p)) return null
      const fd = (() => { try { return readFileSync(p) } catch { return null } })()
      if (!fd) return null
      const text = fd.toString('utf-8')
      return chars === Infinity ? text : text.slice(0, chars) // 字符切片，与 py read_text()[:2400] 同口径
    },
    // worktree 级互斥锁（并发 quality-gates 串行化，根因见 acquireGateLock 头注释）
    acquireGateLock: () => acquireGateLock(gateLockPath(root)),
    // G2-2 凭证协议读写面：收据 deps 与门 deps 同 root，env 用 process.env 原始值
    // （不带 gateEnv 注入的进度文件变量）——envSignature 口径与手工 CLI / pr-pre-merge.sh
    // 一致，同一 HEAD 上任一写方落的收据其他消费者都能复用
    receipts: (() => {
      const receiptDeps = createReceiptDeps(root)
      return {
        writeReceipt: (opts) => writeReceipt(receiptDeps, opts),
        checkReceipt: (opts) => checkReceipt(receiptDeps, opts),
      }
    })(),
  }
}

/**
 * [runGates 拆分] 前置准备：py 实体检查 + base 解析 + worktree 级互斥锁。
 * abort 非 null = fail-fast（实体缺失 / 锁获取失败），调用方直接返回 abort；
 * 否则返回 { base, source, release }（release 必须在门跑完后调用）。
 */
function prepareRun(deps, args) {
  const { side, base: explicitBase } = args
  const groups = args.only ?? null
  const on = (g) => groups === null || groups.includes(g)
  const needsPy = on('coverage') || on('metrics')
  // 增长快照门双通道执行（dev-merge 与 pr-cr-fix 都在标定机上本机跑；CI 异机不接，
  // pr 侧 base 由 pr-lifecycle 显式传目标 dev 分支，门内三点化）
  const onGrowth = (side === 'dev-merge' || side === 'pr-cr-fix') && on('test-growth')

  // fail-fast：py 实体缺失在跑任何门之前报错（不静默跳过、也不白跑重型 typecheck）；
  // --only 排除 py 门时不检查（merge 阶段 1 的 typecheck,test 调用不应因 .agents 缺 py 而阻断）
  const missing = needsPy ? missingPythonEntities(deps) : []
  if (missing.length > 0) {
    return {
      abort: {
        exitCode: 2,
        result: {
          verdict: 'error',
          base: null,
          baseSource: null,
          gates: [],
          error: {
            message: 'pr-cr-fix 门禁脚本实体缺失（.agents 实体不入 git，恢复通道 = refs/skills-snapshot）',
            missing,
            recover: 'git archive refs/skills-snapshot | tar -x -C <workspace 根>',
          },
        },
      },
    }
  }

  // base 消费方 = py 门（coverage/metrics）+ 增长快照门（test-growth，仅 dev-merge 侧）；
  // --only 全部排除时无需解析（也避免在与 base 无关的环境因 ref 缺失而 exit 2）
  let base = null
  let source = 'not-selected(--only 未含需要 base 的门组)'
  if (needsPy || onGrowth) {
    const r = resolveBase({ side, explicitBase }, deps.git)
    base = r.base
    source = r.source
  }

  // worktree 级互斥：同 worktree 同时只允许一个 quality-gates 整体运行（并发两次
  // 会让两个 vitest coverage 跑互删 .tmp 覆盖文件、报 ENOENT 哑 FAIL，根因与修法
  // 见 acquireGateLock 头注释）。获取失败 = 环境错误（exit 2，不自动重试）。
  try {
    const release = deps.acquireGateLock()
    // 持锁后第一步初始化进度产物（截断自己桶 + 按龄清理他桶残留）——持锁事实保证
    // 此刻唯一写者（分析 §3.3 清理路径 1/2）。锁获取失败时不触碰任何进度文件。
    // deps 未注入 progressPath（单测 fake deps）→ 不初始化、不触碰共享 tmpdir。
    const progressPath = deps.progressPath ? initGateProgress(deps.root, { scanDir: deps.progressScanDir ?? tmpdir() }) : null
    return { base, source, release, progressPath }
  } catch (e) {
    return {
      abort: {
        exitCode: 2,
        result: {
          verdict: 'error',
          base,
          baseSource: source,
          gates: [],
          error: {
            message: `quality-gates 互斥锁获取失败：${e.message}`,
            // 结构化锁冲突标志：编排层（dev-merge-gates workflow）据此做让位重跑判定，
            // 不对 message 文本做证据搜索（check-no-text-assertion 门禁语义）
            lockConflict: true,
            recover: '持锁进程在跑则等其结束后重跑（持锁方进度可看：node scripts/quality-gates.mjs --progress）；持锁方已退出或 pid 复用时锁会被自动回收；仍异常时 ps aux | grep quality-gates.mjs 核对，无进程在跑可手动删除报错中的锁文件后重跑',
          },
        },
      },
    }
  }
}

/** [runGates 拆分] gate 2-3：coverage-gate（py）+ 机器盲区判定（消费 coverage.json；
 *  py fail 时产物仍在，判定照跑并叠加明细）。返回首个中止 error 或 null。 */
async function runCoverageBlindspotGates(deps, on, base, gates, progress) {
  if (!on('coverage')) return null
  const covError = await runGateGroupTracked(progress, 'coverage-gate', gates, () => runCoverageGate(deps, base, gates))
  if (covError) return covError
  return runGateGroupTracked(progress, 'coverage-blindspot', gates, () => runBlindspotGate(deps, gates))
}

/**
 * 门组进度包装：gate-started / gate-finished 各一行（门名/判定/耗时/关键失败行）。
 * keyLines 只取 FAIL 条目明细首行（封顶 5 条、每条截 300 字符）——进度文件是排障
 * 证据，不搬整份输出（分析 §3.3 事件模型）。中止 error 记 status ERROR；
 * progress 为 null（单测注入）时直通零开销。
 */
async function runGateGroupTracked(progress, gate, gates, fn) {
  if (!progress) return fn()
  progress.append('gate-started', { gate })
  const start = Date.now()
  const error = await fn()
  const failed = gates.filter((g) => g.status === 'FAIL')
  progress.append('gate-finished', {
    gate,
    status: error ? 'ERROR' : failed.length > 0 ? 'FAIL' : 'PASS',
    durationMs: Date.now() - start,
    keyLines: (error
      ? [String(error.error?.message || error.message || '中止')]
      : failed.map((g) => `${g.name}: ${(g.detail || '').split('\n')[0]}`.slice(0, 300))
    ).slice(0, 5),
  })
  return error
}

/** [runGates 拆分] gate 1-6 按选中组依序执行（fail-fast：各中止类 error 即返回）。 */
async function runSelectedGates(deps, on, onGrowth, base, gates, progress) {
  // 1. typecheck 五处（自跑）
  if (on('typecheck')) await runGateGroupTracked(progress, 'typecheck', gates, () => runTypecheckGates(deps, gates))
  // 2-3. coverage-gate（py）+ 机器盲区判定
  const coverageError = await runCoverageBlindspotGates(deps, on, base, gates, progress)
  if (coverageError) return coverageError
  // 4. metrics-gate（py；coverage 之后——消费同 base coverage.json）
  if (on('metrics')) {
    const metricsError = await runGateGroupTracked(progress, 'metrics-gate', gates, () => runMetricsGate(deps, base, gates))
    if (metricsError) return metricsError
  }
  // 5. 快速守卫测试族（test-suites.mjs 单一登记；恒跑不分 side——过期测试在
  //    dev 合入边界当天红，不再等终局 PR 第一次跑，v0.11.16 两连红的根因修复）
  if (on('test')) await runGateGroupTracked(progress, 'test-suite', gates, () => runTestSuiteGate(deps, gates))
  // 6. 增长快照门（L4'：测试耗时防劣化；仅 dev-merge 侧执行，base 透传上方已解析
  //    口径。SKIP 不计 FAIL——环境不匹配必 WARN 出声，由 test-growth-gate.mjs 输出
  //    status token 区分）
  if (onGrowth) {
    const growthError = await runGateGroupTracked(progress, 'test-growth', gates, () => runTestGrowthGate(deps, base, gates))
    if (growthError) return growthError
  }
  return null
}

/**
 * 聚合编排。返回 { exitCode, result }——result 可直接 --json 序列化；
 * 人可读输出由调用方（main）按 result.gates 渲染。
 * bridge（可选，仅 main 传入）：信号中止状态载体——aborted 时跳过 gates-finished
 * 补写（信号处理器已落终态行）并以信号惯例退出码返回。
 */
export async function runGates(deps, args, bridge = null) {
  const gates = []
  const groups = args.only ?? null
  const on = (g) => groups === null || groups.includes(g)
  // 增长快照门 side 门控（双通道：dev-merge / pr-cr-fix，gate 6 消费）
  const onGrowth = (args.side === 'dev-merge' || args.side === 'pr-cr-fix') && on('test-growth')

  const prep = prepareRun(deps, args)
  if (prep.abort) return prep.abort
  const { base, source, release, progressPath } = prep
  // 进度写好器：deps 注入了 progressPath（生产 = createDefaultDeps）才有；单测 fake deps → null 零开销
  const progress = progressPath ? createProgressWriter(progressPath) : null
  if (bridge) {
    bridge.release = release
    bridge.appendEvent = progress ? (event, fields) => progress.append(event, fields) : null
  }

  try {
    progress?.append('gates-started', { side: args.side, groups: args.only })
    const error = await runSelectedGates(deps, on, onGrowth, base, gates, progress)
    if (bridge?.aborted) {
      // 信号中止：终态行已由信号处理器落盘（gates-finished aborted），不再补第二条
      return { exitCode: bridge.exitCode ?? 1, result: { verdict: 'aborted', base, baseSource: source, gates } }
    }
    let out
    if (error) {
      out = finish(deps, base, source, gates, error)
    } else {
      const hasFail = gates.some((g) => g.status === 'FAIL')
      out = { exitCode: hasFail ? 1 : 0, result: { verdict: hasFail ? 'fail' : 'pass', base, baseSource: source, gates, metrics: buildMetricsBrief(deps) } }
    }
    progress?.append('gates-finished', {
      verdict: out.result.verdict,
      exitCode: out.exitCode,
      gates: gates.map((g) => ({ name: g.name, status: g.status })),
    })
    return out
  } finally {
    release()
  }
}

/** [runGates 拆分] fail-fast 前置：py 实体缺失清单（缺失即中止，不白跑重型 typecheck）。 */
function missingPythonEntities(deps) {
  return [COVERAGE_PY, METRICS_PY]
    .map((f) => join(PY_REL_DIR, f))
    .filter((rel) => !deps.exists(rel))
}

/**
 * G2-2 凭证协议读侧（复用判定）：收据六要素 + mode 全等才复用，否则照跑。
 * deps.receipts 是可选能力注入面——缺失（部分单测裸 deps 只有 exec）= 无凭证能力直接照跑；
 * checkReceipt 抛错（git 异常等环境错误）按 miss 处理：stderr 留一行痕（C-proc-21）后照跑。
 * 收据是执行优化不是判定依据，读侧任何异常都不得改变门执行语义。reusable → push PASS(reused) 条目并返回 true
 * （typecheck 跳过本步执行；test-suite 连 needs 一起跳过，整门复用）。
 */
function tryReuseReceipt(deps, gates, gate) {
  if (!deps.receipts?.checkReceipt) return false
  let result
  try {
    result = deps.receipts.checkReceipt({ gate, mode: 'full' })
  } catch (e) {
    console.error(`[quality-gates] 收据检查异常，照跑（${gate}）：${String(e?.message || e).split('\n')[0]}`)
    return false
  }
  if (!result.reusable) return false
  gates.push({
    name: gate,
    status: 'PASS',
    reused: true,
    detail: `receipt reused (headCommit ${String(result.receipt.headCommit).slice(0, 10)}, producedAt ${result.receipt.producedAt})`,
  })
  return true
}

/**
 * G2-2 凭证协议写侧：门 PASS 后写收据（mode full；typecheck:* / test-suite:* 均为
 * base 无关门，不传 baseRef）。写失败（含实现抛错）返回一行尾注由调用方追加进 detail——
 * 只出声不改 PASS/FAIL 判定。deps.receipts 缺失 = 无凭证能力，静默跳过（与读侧同契约）。
 */
function writeGateReceipt(deps, gate) {
  if (!deps.receipts?.writeReceipt) return null
  try {
    const r = deps.receipts.writeReceipt({ gate, mode: 'full' })
    return r.ok ? null : `收据未写（${r.reason}）：${r.detail || ''}`
  } catch (e) {
    return `收据未写（write-receipt-error）：${String(e.message)}`
  }
}

/** detail 尾部追加收据尾注（PASS 门无 detail 时尾注即 detail 全文）。 */
function withReceiptNote(detail, note) {
  return note ? (detail ? `${detail}\n${note}` : note) : detail
}

/** [runGates 拆分] gate 1：typecheck 五处（命令/cwd 与 pr-pre-merge.sh 同款）。 */
async function runTypecheckGates(deps, gates) {
  for (const step of buildTypecheckSteps()) {
    if (tryReuseReceipt(deps, gates, step.name)) continue
    const r = await deps.exec(step.cmd, step.args, step.cwd)
    const ok = r.status === 0
    gates.push({
      name: step.name,
      status: ok ? 'PASS' : 'FAIL',
      detail: withReceiptNote(ok ? '' : typecheckFailDetail(step, r), ok ? writeGateReceipt(deps, step.name) : null),
    })
  }
}

/** gate 5 的执行计划（devGate 族 + 前置 needs），导出供单测锁定。 */
export function buildSuiteSteps() {
  return SUITES
    .filter((s) => s.devGate)
    .map((s) => ({
      name: `test-suite:${s.id}`,
      needs: s.needs.map((n) => n.split(/\s+/)),
      args: s.cmd.split(/\s+/),
    }))
}

/**
 * [runGates 拆分] gate 5：快速守卫测试族（恒跑）。清单 = scripts/test-suites.mjs 的
 * SUITES（devGate: true 子集）；needs（如 prepare-builtin-extensions）先跑，失败即
 * 该族 FAIL 不再跑本体。命令与 ci.yml 对应步骤文本一致（对账器保证不漂移）。
 */
export async function runTestSuiteGate(deps, gates) {
  for (const step of buildSuiteSteps()) {
    // 整门复用：收据可复用时 needs 与本体都不执行
    if (tryReuseReceipt(deps, gates, step.name)) continue
    let needFail = null
    for (const need of step.needs) {
      const r = await deps.exec(need[0], need.slice(1), '')
      if (r.status !== 0) {
        needFail = `前置 ${need.join(' ')} 失败：${tailLines((r.stderr || '') + (r.stdout || ''), 15)}`
        break
      }
    }
    if (needFail) {
      gates.push({ name: step.name, status: 'FAIL', detail: needFail })
      continue
    }
    const r = await deps.exec(step.args[0], step.args.slice(1), '')
    const ok = r.status === 0
    let detail = ''
    if (!ok) {
      // spawn 失败（status null）时 stderr/stdout 恒空——同 typecheck 门实发过的哑 FAIL
      // 形态（node 版本管理器漏 PATH），补恢复动作线索
      detail = r.status === null && r.error
        ? `命令无法执行：${step.args[0]} 不在 PATH 或不可执行（${r.error.message}）。恢复：确保 pnpm/npx 在 PATH 中（node 版本管理器环境需先加载）`
        : tailLines((r.stderr || '') + (r.stdout || ''), 20)
    }
    // 前置失败分支已在上方 continue，收据只在本体 PASS 后写（mode full，无 base）
    gates.push({ name: step.name, status: ok ? 'PASS' : 'FAIL', detail: withReceiptNote(detail, ok ? writeGateReceipt(deps, step.name) : null) })
  }
}

/** spawn 失败（status null：命令不在 PATH / 不可执行）时 stderr 与 stdout 恒空——
 *  若只拼两者会呈现为无 detail 的哑 FAIL（node 版本管理器环境漏 PATH 实例，typecheck
 *  四门齐挂且无任何线索）。此处把 r.error 与恢复动作报进 detail。 */
function typecheckFailDetail(step, r) {
  if (r.status === null && r.error) {
    return `命令无法执行：${step.cmd} 不在 PATH 或不可执行（${r.error.message}）。` +
      `注：脚本已把 node 实际安装位（含 symlink 解析）与 pnpm 官方目录追加进 PATH，仍未找到。` +
      `恢复：确保 pnpm/npx 在 PATH 中（node 版本管理器环境需先加载，如 nvm.sh）`
  }
  return tailLines((r.stderr || '') + (r.stdout || ''), 30)
}

/**
 * [runGates 拆分] gate 6：增长快照门（test-growth-gate.mjs 子进程，仅 dev-merge 侧，
 * side 门控在 runGates）。退出码映射：0 = PASS 或 SKIP（SKIP 靠输出 status token 区分，
 * STATUS_RE 单源自 test-growth-gate.mjs）；1 = FAIL（detail 取输出尾部）；2 = 用法/环境
 * 错误 → 转 exit 2 中止（与 py 门工具错误同语义）。
 */
async function runTestGrowthGate(deps, base, gates) {
  const r = await deps.exec('node', ['scripts/test-growth-gate.mjs', '--base', base], '')
  const out = (r.stdout || '') + (r.stderr || '')
  if (r.status === null && r.error) {
    gates.push({
      name: 'test-growth',
      status: 'FAIL',
      detail: `命令无法执行：node scripts/test-growth-gate.mjs（${r.error.message}）。恢复：确保 node 在 PATH 中（node 版本管理器环境需先加载）`,
    })
    return null
  }
  if (r.status === 2) {
    return { exitCode: 2, error: { message: 'test-growth-gate 用法/环境错误（exit 2）', detail: tailLines(out, 30) } }
  }
  const status = r.status === 0 ? (out.match(STATUS_RE)?.[1] === 'SKIP' ? 'SKIP' : 'PASS') : 'FAIL'
  // test-growth 门明细全量保留：包名排序下靠前的 FAIL 块（如 core）会被小尾窗截掉，
  // 造成「每轮随机爆一个包」的假象（2026-12-09 实证：core files 恒红六轮不可见）。
  gates.push({ name: 'test-growth', status, detail: tailLines(out, 1000) })
  return null
}

/**
 * [runGates 拆分] gate 2：coverage-gate（py 子进程）。返回中止 error 对象或 null
 * （null = 正常推进；status 0/1 记 PASS/FAIL 后继续——产物 coverage.json 照常消费）。
 */
async function runCoverageGate(deps, base, gates) {
  const cov = await deps.runPython(buildCoverageCommand(join(PY_REL_DIR, COVERAGE_PY), base))
  if (cov.status === null || cov.error) {
    return { exitCode: 2, error: { message: `coverage-gate.py 无法执行（python3 缺失或不可执行）`, detail: String(cov.error || '') } }
  }
  if (cov.status === 2) {
    return { exitCode: 2, error: { message: 'coverage-gate.py 工具错误（exit 2）', detail: tailLines((cov.stderr || '') + (cov.stdout || ''), 30) } }
  }
  gates.push({
    name: 'coverage-gate',
    status: cov.status === 0 ? 'PASS' : 'FAIL',
    detail: tailLines((cov.stdout || '') + (cov.stderr || ''), 15),
  })
  return null
}

/** [runGates 拆分] gate 3：机器盲区判定（judgeNoLcov，见其头注释）。 */
function runBlindspotGate(deps, gates) {
  const report = deps.readReviewJson('coverage.json')
  if (!report) {
    return {
      exitCode: 2,
      error: {
        message: 'coverage.json 读取/解析失败（coverage-gate.py 已跑但产物不可用）',
        detail: join(deps.reviewDir ?? join(deps.root, '.review'), 'coverage.json'),
      },
    }
  }
  const blindspot = judgeNoLcov(report, deps.readHead, loadExemptFiles(deps.root))
  gates.push({
    name: 'coverage-blindspot',
    status: blindspot.violations.length > 0 ? 'FAIL' : 'PASS',
    detail: blindspot.violations.length > 0
      ? `${blindspot.violations.length} 个新增可执行文件无 lcov 记录：` +
        blindspot.violations.map((v) => `\n  - ${v.file} —— ${v.fix}`).join('')
      : (blindspot.exempt.length > 0 ? `${blindspot.exempt.length} 个文件走豁免通道（可见登记，不静默）` : ''),
    exempt: blindspot.exempt,
    violations: blindspot.violations,
  })
  return null
}

/**
 * [runGates 拆分] gate 4：metrics-gate（py 子进程）。返回中止 error 对象或 null。
 */
async function runMetricsGate(deps, base, gates) {
  const met = await deps.runPython(buildMetricsCommand(join(PY_REL_DIR, METRICS_PY), base))
  if (met.status === null || met.error) {
    return { exitCode: 2, error: { message: 'metrics-gate.py 无法执行（python3 缺失或 fallow 未安装）', detail: String(met.error || '') } }
  }
  if (met.status === 2) {
    return { exitCode: 2, error: { message: 'metrics-gate.py 工具错误（exit 2）', detail: tailLines((met.stderr || '') + (met.stdout || ''), 30) } }
  }
  gates.push({
    name: 'metrics-gate',
    status: met.status === 0 ? 'PASS' : 'FAIL',
    detail: tailLines((met.stdout || '') + (met.stderr || ''), 15),
  })
  return null
}

/** [runGates 拆分] metrics 报告呈报摘要（决策 4：降级为机器报告，不逐条 LLM 核查）。 */
function buildMetricsBrief(deps) {
  const metricsReport = deps.readReviewJson('metrics.json')
  return metricsReport
    ? {
        warn: (metricsReport.warn || []).map((w) => `${w.path || (w.files || []).join(',') || '?'}${w.line ? ':' + w.line : ''} ${w.reason || ''}`.trim()).slice(0, 20),
        targets: (metricsReport.targets?.high_crap || []).map((t) => `${t.path}:${t.line} ${t.name} (crap=${t.crap})`),
      }
    : null
}

function finish(deps, base, source, gates, { exitCode, error }) {
  return { exitCode, result: { verdict: 'error', base, baseSource: source, gates, error } }
}

function tailLines(text, n) {
  const lines = String(text).split('\n').filter((l) => l.trim())
  return lines.slice(-n).join('\n')
}

function renderHuman(result) {
  const out = []
  out.push(`[quality-gates] base=${result.base} (${result.baseSource})`)
  for (const g of result.gates) {
    out.push(`[quality-gates] ${g.name} ${g.status}`)
    if (g.detail) out.push(g.detail.split('\n').map((l) => `  ${l}`).join('\n'))
  }
  if (result.metrics && (result.metrics.warn.length || result.metrics.targets.length)) {
    out.push(`[quality-gates] metrics 报告呈报（warn=${result.metrics.warn.length} targets=${result.metrics.targets.length}，机器报告不逐条核查；深查走 code-overdesign-audit / architecture-decay-audit 手动通道）`)
    for (const w of result.metrics.warn) out.push(`  [warn] ${w}`)
    for (const t of result.metrics.targets) out.push(`  [target] ${t}`)
  }
  if (result.error) {
    out.push(`[quality-gates] ERROR ${result.error.message}`)
    if (result.error.missing) for (const m of result.error.missing) out.push(`  缺失: ${m}`)
    if (result.error.recover) out.push(`  恢复: ${result.error.recover}`)
    if (result.error.detail) out.push(result.error.detail.split('\n').map((l) => `  ${l}`).join('\n'))
  }
  out.push(`[quality-gates] verdict=${result.verdict}`)
  return out.join('\n')
}

export async function main(argv) {
  let args
  try {
    args = parseGateArgs(argv)
  } catch (e) {
    console.error(String(e.message))
    process.exit(2)
  }
  if (args.help) {
    console.log(`用法：${GATE_USAGE}\n门组：typecheck ×5 / coverage-gate / 机器盲区 / metrics-gate / test-suite / test-growth（仅 dev-merge）\n--progress [bucket]：只读渲染增量进度文件（不持锁、不跑门）；bucket 缺省 = 当前 worktree 的桶`)
    process.exit(0)
  }
  if (args.progress) {
    // 只读子命令：不持锁、不跑门（分析 §3.3 机器读通道）；bucket 显式传入可看其他 worktree 的运行
    let progressPath = null
    if (args.progressBucket) {
      progressPath = join(tmpdir(), `taiji-quality-gates-${args.progressBucket}.progress.jsonl`)
    } else {
      try {
        progressPath = gateProgressPath(createDefaultDeps().root)
      } catch {
        // 不在 git 仓库内：无 worktree 桶可推导 → 指引显式传 bucket
        console.error('[quality-gates] --progress 未传 bucket 且当前目录不在 git 仓库内，无法推导默认桶；用法：--progress <16位hex bucket>')
        process.exit(2)
      }
    }
    console.log(renderProgress(progressPath))
    process.exit(0)
  }
  // 信号中止状态载体：installGateSignalHandlers（转发/释放锁/落终态行）与
  // runGates（短路后续门、退出码）之间共享；tracker 收集在跑门子进程组
  const bridge = { tracker: createChildTracker(), release: null, appendEvent: null, aborted: false, exitCode: null }
  installGateSignalHandlers({ tracker: bridge.tracker, bridge })
  const deps = createDefaultDeps(process.cwd(), { childTracker: bridge.tracker, isAborted: () => bridge.aborted })
  const { exitCode, result } = await runGates(deps, args, bridge)
  if (args.json) console.log(JSON.stringify(result, null, 2))
  else console.log(renderHuman(result))
  process.exit(exitCode)
}

// 被 import 时不执行（vitest 消费纯函数）；直接 node 执行时进 main
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main(process.argv.slice(2))
}
