#!/usr/bin/env node
/**
 * gate-scope-map.mjs —— 门依赖表 + 路径→门影响图（代码常量 SSOT，P1-1 ②）。
 *
 * 谁消费：
 *   - dev-merge-gates / pr-lifecycle 修复循环计算 `--only` 定向复跑集：
 *       node scripts/gate-scope-map.mjs --failed <门,门> --from-sha <sha> [--base <ref>] --json
 *     输出 = 失败门 ∪ 下游依赖门 ∪ 受 fixer 新 commit 路径影响的门（并集），映射外路径保守回退全量。
 *   - G1-2 ⑥ 契约单测锁定规则表（多规则命中取并集、禁止首条短路）。
 *
 * 门名 = quality-gates.mjs --only 的组名：typecheck / coverage / metrics / test / test-growth
 * （coverage 连带 coverage-blindspot；test = scripts/test-suites.mjs 注册的 4 族）。
 * 映射外路径（下方规则都没命中）→ 返回 null，调用方回退全量重跑：宁多跑不漏判。
 *
 * 维护纪律：新增门或改触发面只改本文件（规则表 + 依赖表），不改调用方；规则与实际扫描域
 * 的对账由 scripts/__tests__/gate-scope-map.test.mjs 锁定（test-guard/** → test 等边有源码锚点）。
 */
import { TEST_FILE_RE } from './test-file-patterns.mjs'


/** 门依赖表：downstream[g] = g 失败/重跑时必须连带重跑的门 */
export const DOWNSTREAM = {
  coverage: ['metrics'],
  metrics: [],
  typecheck: [],
  test: [],
  'test-growth': [],
}

/**
 * 路径→门规则表（顺序无关，取并集）。每条：{ re, gates, why, testFile? }。
 * why 必须指向真实的消费点（文件:行号或机制），防「凭感觉加触发面」。
 * testFile: true = 该规则专门给测试文件口径（测试文件不走带 test 组的非 testFile 规则——
 * 见 gatesForPath 的互斥逻辑）。
 */
export const RULES = [
  // 生产源码与包清单：同时触发 5 组
  {
    re: /^(packages|apps|extensions)\/.*\/src\/.*\.(ts|tsx|mts|vue)$/,
    gates: ['typecheck', 'coverage', 'test-growth', 'test'],
    why: 'test-growth-gate.mjs:315-328 拦生产码顶层 import/barrel 装载劣化；test-suites.mjs 4 族多族直扫 packages/**/extensions/**',
  },
  {
    re: /^(packages|apps|extensions)\/[^/]+\/package\.json$/,
    gates: ['typecheck', 'coverage', 'test-growth', 'test'],
    why: '包清单改依赖/脚本影响全部编译与测试面',
  },
  // 配置与工具链
  { re: /(^|\/)tsconfig[^/]*\.json$/, gates: ['typecheck'], why: 'tsconfig include/exclude 直接改变类型检查面' },
  {
    re: /^(docs\/testing\/domain-map\.json|package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|tsconfig\.base\.json|vitest\.config\.ts|test-guard\/.*)$/,
    gates: ['test-growth', 'coverage', 'test'],
    why: 'test-growth-gate.mjs:97-105 SHARED_INPUT_FILES + test-guard/ 前缀（任一变更漂移全部包默认档收集集）；check-host-strip-env-keys-sync.test.mjs:16-18 / validate-e2e-map.test.mjs:206 直读真仓 test-guard/',
  },
  {
    re: /^(pnpm-lock\.yaml|pnpm-workspace\.yaml)$/,
    gates: ['typecheck', 'test'],
    why: '锁文件改变依赖类型解析与 builtin-ext-bundle 内联产物',
  },
  { re: /^scripts\/coverage-file-exempt\.json$/, gates: ['coverage'], why: 'coverage-gate 文件豁免清单' },
  { re: /^scripts\/test-growth-(gate\.mjs|snapshot\.json)$/, gates: ['test-growth'], why: '门脚本本体与基线快照' },
  {
    re: /^(scripts\/.*|taste-lint\/.*|resources\/plugins\/.*|\.githooks\/.*|docs\/constraints\.json|\.github\/workflows\/ci\.yml|docs\/architecture\/.*|docs\/extensions\/subagents\/.*)$/,
    gates: ['test'],
    why: 'scripts-guards 族（scripts/__tests__ 直扫以上目录）、resources-plugins 族、builtin-ext-bundle（门禁脚本变更重建内联产物）',
  },
  // 叶子测试文件（直接复用单源 TEST_FILE_RE；与上面规则并集，不被首条短路）
  {
    re: TEST_FILE_RE,
    gates: ['test-growth', 'typecheck', 'coverage'],
    why: '测试文件变动影响耗时防劣化测量、测试 tsconfig 类型检查与覆盖率；不触发无关门',
    testFile: true,
  },
  { re: /(^|\/)__tests__\//, gates: ['test-growth', 'typecheck', 'coverage'], why: '共享 __tests__/ helper 被多测试导入，口径与叶子测试同' },
  // 纯文档：除受检文档（上方 scripts 规则里的 docs/architecture/**、docs/extensions/subagents/**、
  // docs/constraints.json、docs/testing/domain-map.json）外不触发任何代码门
  { re: /\.md$/, gates: [], why: '纯文档无代码门' },
]

/** 不触发任何门的「零门」集合（规则显式给空 gates = 有意判定为无影响，与映射外区分） */
export const NO_GATE = 'none'

/** 被 test-suite 族显式清单跑的测试目录（scripts/test-suites.mjs SCRIPTS_GUARD_FILES 等）：其下测试文件保留 test 边 */
export const TEST_GUARDED_TEST_DIRS = ['scripts/__tests__/']

/** 门名合法性 */

export const GATES = ['typecheck', 'coverage', 'metrics', 'test', 'test-growth']

/** 单路径命中的门集合（并集；无命中返回 null = 映射外） */
export function gatesForPath(p) {
  const hit = new Set()
  let matched = false
  // 测试文件不走「生产源码」规则（src/**.ts 会把 __tests__/*.ts 与 *.test.ts 一起吞掉并带上 test 组）：
  // 叶子测试 / __tests__ 规则单独给口径。例外 = 真被某 test-suite 族显式清单跑的测试目录
  //（scripts/__tests__ 在 scripts-guards 清单内）——它们本来就该带 test。
  const isTest = TEST_FILE_RE.test(p) || /(^|\/)__tests__\//.test(p)
  const inGuardedTestDir = TEST_GUARDED_TEST_DIRS.some((d) => p.startsWith(d))
  for (const r of RULES) {
    if (isTest && !inGuardedTestDir && !r.testFile && r.gates.includes('test')) continue
    if (r.re.test(p)) { matched = true; for (const g of r.gates) hit.add(g) }
  }
  if (!matched) return null // 映射外
  return hit.size === 0 ? NO_GATE : hit
}

/**
 * 路径集合 → 门集合。任一路径映射外即返回 'all'（保守回退全量）。
 * 返回 { gates: string[] | 'all', unknownPaths: string[] }
 */
export function gatesForPaths(paths) {
  const union = new Set()
  const unknownPaths = []
  for (const p of paths) {
    const g = gatesForPath(p)
    if (g === null) unknownPaths.push(p)
    else if (g !== NO_GATE) for (const x of g) union.add(x)
  }
  if (unknownPaths.length > 0) return { gates: 'all', unknownPaths }
  return { gates: [...union].sort(), unknownPaths: [] }
}

/** 失败门 ∪ 下游 ∪ 受影响门（--only 复跑集）。映射外 → 'all'。 */
export function resolveOnlySet({ failed, changedPaths }) {
  const failedSet = new Set(failed)
  for (const f of failed) for (const d of DOWNSTREAM[f] ?? []) failedSet.add(d)
  const impacted = gatesForPaths(changedPaths)
  if (impacted.gates === 'all') return { only: 'all', reason: `映射外路径：${impacted.unknownPaths.slice(0, 5).join(', ')}${impacted.unknownPaths.length > 5 ? '…' : ''}`, failed: [...failedSet] }
  const only = new Set([...failedSet, ...impacted.gates])
  return { only: [...only].sort(), reason: null, failed: [...failedSet] }
}

// ── CLI ───────────────────────────────────────────────────────────────────
if (import.meta.url === `file://${process.argv[1]}`) {
  const argv = process.argv.slice(2)
  const arg = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined }
  const failed = (arg('--failed') ?? '').split(',').map((s) => s.trim()).filter(Boolean)
  const fromSha = arg('--from-sha')
  const json = argv.includes('--json')
  const bad = failed.filter((g) => !GATES.includes(g))
  if (bad.length > 0) {
    console.error(`用法错误：--failed 含未知门 ${bad.join(',')}（合法：${GATES.join(',')}）`)
    process.exit(2)
  }
  let changedPaths = []
  if (fromSha) {
    try {
      const { execFileSync } = await import('node:child_process')
      changedPaths = execFileSync('git', ['diff', '--name-only', `${fromSha}..HEAD`], { encoding: 'utf-8' }).split('\n').filter(Boolean)
    } catch (e) {
      console.error(`git diff ${fromSha}..HEAD 失败：${e.message}`)
      process.exit(2)
    }
  }
  const res = resolveOnlySet({ failed, changedPaths })
  if (json) console.log(JSON.stringify({ ...res, changedPaths }))
  else {
    console.log(`[gate-scope-map] only=${res.only === 'all' ? 'ALL（保守全量）' : res.only.join(',')}`)
    if (res.reason) console.log(`  原因：${res.reason}`)
    console.log(`  失败门（含下游）：${res.failed.join(',') || '（无）'}`)
    console.log(`  改动路径：${changedPaths.length} 条`)
  }
}
