#!/usr/bin/env node
// fallow-ignore-file unused-file — 本脚本由 pr-lifecycle workflow 经子进程 node 调起（字符串命令通道），静态 import 图不可见
/**
 * ci-pre-gate.mjs — CI 前的本地确定性检查全集（CI 是合并前最后一道防线的前置拦截面）
 *
 * 为什么存在：历史上大量 PR CI Invariants / typecheck-packages / scripts-guards 失败是
 * 「本地全绿、push 后 CI 才第一次全量跑」。根因是 pre-commit 按 staged 路径触发且
 * pr-pre-merge.sh 不含 scripts-guards / holder·main typecheck / Invariants 全仓守卫。
 * 本脚本把这些确定性检查在本地一次全量跑齐（实测干净仓约 1 分钟），聚合全部失败项
 * 一次报出（学习 CI Invariants 的 continue-on-error 聚合语义，不首败即停让人来回修）。
 *
 * 用法：
 *   node scripts/ci-pre-gate.mjs --base <base-ref> [--json]
 * 退出码：0 = 全部通过；1 = 检查红（清单见输出与末行 CI_PRE_GATE_JSON）；2 = 参数/工具错误
 *
 * 单一数据源纪律：
 *   - 守卫测试族不抄文件清单：直接调 quality-gates.mjs --only test（内部读 test-suites.mjs SUITES）；
 *   - 与 ci.yml 步骤的对账锚点用每项 ciKey 字段（即 ci-gate-parity.json 的 key 原文），由
 *     check-ci-gate-parity.mjs 的 pre-ci surface 锚点机制机器校验，防清单与 CI 漂移。
 */

import { spawnSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const PRE_GATE_JSON_PREFIX = 'CI_PRE_GATE_JSON:'

/** 运行环境（与 quality-gates 同口径剥宿主 TAIJI_AGENT_DATA_DIR，走 vitest/test-guard 自身防线）。 */
function cleanEnv() {
  const env = { ...process.env }
  delete env.TAIJI_AGENT_DATA_DIR
  return env
}

const nodeCmd = (script, ...args) => ({ label: script, cmd: 'node', args: [script, ...args] })
const pyCmd = (script, ...args) => ({ label: script, cmd: 'python3', args: [script, ...args] })
const pnpmFilter = (pkg, script) => ({ label: `${pkg} ${script}`, cmd: 'pnpm', args: ['--filter', pkg, 'run', script] })

/** CI 中 TypeCheck-packages / Lint 有、pr-pre-merge.sh 未覆盖的 typecheck。 */
export const EXTRA_TYPECHECKS = [
  { ciKey: 'typecheck-packages::TypeCheck - main (electron)', item: { label: 'typecheck:electron-main', ...pnpmFilter('@taiji/electron', 'typecheck:main') } },
  { ciKey: 'typecheck-packages::TypeCheck - holder (electron)', item: { label: 'typecheck:electron-holder', ...pnpmFilter('@taiji/electron', 'typecheck:holder') } },
  { ciKey: 'typecheck-packages::TypeCheck - extension-protocol', item: { label: 'typecheck:extension-protocol', ...pnpmFilter('@zhushanwen/extension-protocol', 'typecheck') } },
  { ciKey: 'typecheck-packages::TypeCheck - subagent-engine-sdk', item: { label: 'typecheck:subagent-engine-sdk', ...pnpmFilter('@zhushanwen/subagent-engine-sdk', 'typecheck') } },
  { ciKey: 'typecheck-packages::TypeCheck - subagent-core', item: { label: 'typecheck:subagent-core', ...pnpmFilter('@zhushanwen/subagent-core', 'typecheck') } },
]

/** Invariants 全仓纯脚本守卫（每条独立 cmd/args，无需 staged 上下文、不写 .agents、不触网）。 */
export const INVARIANT_GUARDS = [
  { ciKey: 'invariants::ENV whitelist SSOT check', cmd: pyCmd('.githooks/check_env_whitelist_sync.py') },
  { ciKey: 'invariants::Contract index sync guard (C-ext-33)', cmd: nodeCmd('scripts/compat/probe/contracts-index-sync.mjs', '.') },
  { ciKey: 'invariants::Producer assert probe (C-ext-33)', cmd: nodeCmd('scripts/compat/probe/producer-assert.mjs', '.') },
  { ciKey: 'invariants::Structure wiring check (non-workspace packages)', cmd: nodeCmd('scripts/check-structure-wiring.mjs') },
  { ciKey: 'invariants::Layering registry sync check', cmd: pyCmd('.githooks/check_layering_registry_sync.py') },
  { ciKey: 'invariants::Path whitelist check', cmd: pyCmd('.githooks/check_path_whitelist.py') },
  { ciKey: 'invariants::Runtime bundle static checks (noExternal parity + CJS bans)', cmd: { label: 'validate-runtime-bundle --static-only', cmd: 'bash', args: ['scripts/validate-runtime-bundle.sh', '--static-only'] } },
  { ciKey: 'invariants::pi semantics registry guard (G1)', cmd: nodeCmd('scripts/check-pi-semantics.mjs') },
  {
    ciKey: 'invariants::Engine package boundary guards (W9)',
    cmd: {
      label: 'engine-boundary 组',
      steps: [
        nodeCmd('.githooks/check-engine-sdk-boundary.mjs'),
        nodeCmd('scripts/check-engine-package-boundary.mjs'),
        nodeCmd('packages/subagent-core/scripts/check-engine-spawn-guard.mjs'),
      ],
    },
  },
  { ciKey: 'invariants::pi sync derived anchors guard', cmd: nodeCmd('scripts/check-pi-sync.mjs') },
  { ciKey: 'invariants::Model reference drift guard (D8)', cmd: nodeCmd('scripts/check-model-references.mjs') },
  { ciKey: 'invariants::Thinking diff probe (G3)', cmd: nodeCmd('scripts/diff-probe-thinking.mjs') },
  { ciKey: 'invariants::Subagent channel bans (G4, full-repo)', cmd: pyCmd('.githooks/check_subagent_channels.py', '--all') },
  { ciKey: 'invariants::Subagent-core closure guard (D9-①)', cmd: nodeCmd('scripts/check-subagent-core-closure.mjs') },
  { ciKey: 'invariants::Subagent-core value-cycle guard (C-data-27)', cmd: nodeCmd('scripts/check-subagent-core-value-cycles.mjs') },
  { ciKey: 'invariants::Global slot-key ownership guard (C-state-20)', cmd: nodeCmd('scripts/check-global-slot-keys.mjs') },
  { ciKey: 'invariants::领域类型路径单源（D2 检查）', cmd: nodeCmd('scripts/check-domain-type-path.mjs') },
  { ciKey: 'invariants::Subagent-service boundary guard (H3)', cmd: nodeCmd('scripts/check-subagent-service-boundary.mjs') },
  { ciKey: 'invariants::Record write surface guard (H4)', cmd: nodeCmd('scripts/check-record-write-surface.mjs') },
  { ciKey: 'invariants::Rename freeze whitelist guard (B0)', cmd: nodeCmd('scripts/check-rename-freeze.mjs') },
  { ciKey: 'invariants::Subagent group identity contract guard (M1)', cmd: nodeCmd('scripts/check-subagent-group-contract.mjs') },
  { ciKey: 'invariants::Unsafe stream writes guard', cmd: nodeCmd('scripts/check-unsafe-stream-writes.mjs') },
  { ciKey: 'invariants::Prompt outposts guard (A2, full-repo)', cmd: pyCmd('.githooks/check_prompt_outposts.py', '--all') },
  { ciKey: 'invariants::Alias-tsconfig sync guard', cmd: nodeCmd('scripts/check-alias-tsconfig-sync.mjs') },
  { ciKey: 'invariants::Vitest test-guard mount guard', cmd: nodeCmd('scripts/check-vitest-guard.mjs') },
  {
    ciKey: 'invariants::Test registry and pool guards',
    cmd: {
      label: 'registry-pools 组',
      steps: [
        nodeCmd('scripts/check-domain-map.mjs'),
        nodeCmd('scripts/check-domain-slices.mjs'),
        nodeCmd('scripts/check-zero-mock-pool.mjs'),
        nodeCmd('scripts/check-integration-carriers.mjs'),
        nodeCmd('scripts/check-integration-fs-pool.mjs'),
        nodeCmd('scripts/check-real-tests-map.mjs'),
        nodeCmd('scripts/validate-e2e-map.mjs'),
      ],
    },
  },
  { ciKey: 'invariants::Test suite wiring reconciliation', cmd: nodeCmd('scripts/check-test-suite-wiring.mjs') },
  { ciKey: 'invariants::Hook script antipattern guard (G3)', cmd: pyCmd('.githooks/check_hook_exitcode_antipattern.py') },
  { ciKey: 'invariants::review-fix-loop dual-implementation parity guard', cmd: nodeCmd('scripts/check-rfl-parity.mjs') },
  { ciKey: 'invariants::History read-model anti-regression guard (RL1)', cmd: nodeCmd('scripts/check-history-read-model.mjs') },
]

/**
 * 发布面检查（C-proc-11）：dist 需先构建，按 diff 触及 package.json / tsup 配置时触发，
 * 避免无关 PR 每次都付全量 dist 构建成本。dist 构建包清单对齐 ci.yml「Build dist packages」步。
 */
export const PUBLISH_SURFACE_KEY = 'invariants::Publish surface guard (C-proc-11)'
const DIST_BUILD_PACKAGES = [
  '@zhushanwen/state-machine', '@zhushanwen/extension-protocol', '@zhushanwen/session-delivery',
  '@zhushanwen/subagent-core', '@zhushanwen/pi-rpc', '@zhushanwen/subagent-engine-sdk',
  '@zhushanwen/pi-subagent-cli', '@zhushanwen/zcode-subagent-cli', '@zhushanwen/session-core',
  '@zhushanwen/zcode-session-source',
]

export function shouldRunPublishSurface(diffFiles) {
  return (diffFiles ?? []).some((f) => /(^|\/)package\.json$|(^|\/)tsup\.config\.|publishConfig/.test(f))
}

export function parseArgs(argv) {
  const out = { base: '', json: false }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--base') {
      out.base = argv[++i] ?? ''
      if (!out.base) return { ok: false, error: '--base 需要 ref 值' }
    } else if (a === '--json') {
      out.json = true
    } else {
      return { ok: false, error: `未知参数：${a}` }
    }
  }
  if (!out.base) return { ok: false, error: '缺少必填 --base <ref>' }
  return { ok: true, ...out }
}

function defaultRunner(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, { cwd: opts.cwd ?? process.cwd(), env: opts.env ?? cleanEnv(), encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  if (res.error) return { code: 127, stdout: res.stdout ?? '', stderr: `${res.stderr ?? ''}\n${String(res.error.message ?? res.error)}` }
  return { code: res.status ?? 1, stdout: res.stdout ?? '', stderr: res.stderr ?? '' }
}

/** 执行一个多步命令组（任一子步失败记失败并汇总子步失败详情；返回 code 与合并输出）。 */
function runCommandTree(spec, runner) {
  if (Array.isArray(spec.steps)) {
    let code = 0
    let out = ''
    let err = ''
    for (const sub of spec.steps) {
      const r = runner(sub.cmd, sub.args)
      out += `\n$ ${sub.cmd} ${sub.args.join(' ')}\n${r.stdout}`
      err += r.stderr
      if (r.code !== 0 && code === 0) code = r.code
    }
    return { code, stdout: out, stderr: err }
  }
  return runner(spec.cmd, spec.args)
}

/** 执行单条检查项（quality-gates 套件族做 --json 解析展开每个失败族）。 */
function runOneCheck(entry, runner = defaultRunner) {
  const r = runCommandTree(entry.cmd, runner)
  if (entry.kind === 'suites' && r.stdout.trim() !== '') {
    try {
      const j = JSON.parse(r.stdout.trim())
      const gates = Array.isArray(j.gates) ? j.gates : []
      const failedSuites = gates.filter((g) => g.status !== 'PASS' && g.status !== 'SKIP' && g.status !== 'WARN')
      if (r.code !== 0 && failedSuites.length > 0) {
        return {
          label: entry.label,
          code: r.code,
          ciKeys: failedSuites.map((g) => g.name),
          details: failedSuites.map((g) => `${g.name}: ${g.status} ${g.detail || ''}`.trim()),
          excerpt: failedSuites.map((g) => `${g.name}: ${g.detail || g.status}`).join('\n').split('\n').slice(-25).join('\n'),
        }
      }
    } catch { /* 非纯 JSON 时按原始输出兜底 */ }
  }
  const raw = `${r.stderr}\n${r.stdout}`.trim()
  return {
    label: entry.label,
    code: r.code,
    ciKeys: entry.ciKey ? [entry.ciKey] : [],
    details: [`exit=${r.code}`],
    excerpt: raw.split('\n').filter(Boolean).slice(-20).join('\n'),
  }
}

/**
 * 主执行（IO 注入：runner 与 diffFilesProvider 供单测替换）。
 * 全部检查组并行无关、按序全跑不首败即停，聚合所有失败项一次返回。
 */
export function runPreCiChecks({ base, runner = defaultRunner, diffFilesProvider = null, skipCompat = false } = {}) {
  // 读 diff 文件清单（发布面按 diff 触发）
  const dfRes = runner('git', ['diff', '--name-only', `${base}...HEAD`])
  if (dfRes.code !== 0) {
    return { ok: false, toolError: `git diff ${base}...HEAD 失败（exit ${dfRes.code}）：${dfRes.stderr}`, results: [] }
  }
  const diffFiles = typeof diffFilesProvider === 'function' ? diffFilesProvider() : dfRes.stdout.split('\n').map((s) => s.trim()).filter(Boolean)

  const entries = [
    ...EXTRA_TYPECHECKS.map((x) => ({ label: x.item.label, ciKey: x.ciKey, cmd: x.item })),
    { label: 'test-suites 守卫测试四族（taste-lint / resources-plugins / builtin-ext-bundle / scripts-guards）', kind: 'suites', cmd: { label: 'quality-gates --only test', cmd: 'node', args: ['scripts/quality-gates.mjs', '--side', 'pr-cr-fix', '--only', 'test', '--json'] } },
    ...INVARIANT_GUARDS.map((x) => ({ label: x.cmd.label, ciKey: x.ciKey, cmd: x.cmd })),
  ]
  if (!skipCompat) {
    entries.push({ ciKey: 'lint::Compat PR gate', label: 'compat judge --pr', cmd: { label: 'compat judge', cmd: 'node', args: ['scripts/compat/judge.mjs', 'judge', '--pr', '--base', base, '--json'] } })
  }

  if (shouldRunPublishSurface(diffFiles)) {
    entries.push({
      label: 'publish-surface 发布面（含 dist build）',
      ciKey: PUBLISH_SURFACE_KEY,
      cmd: {
        label: 'publish-surface 组',
        steps: [
          ...DIST_BUILD_PACKAGES.map((p) => ({ label: `build ${p}`, cmd: 'pnpm', args: ['--filter', p, 'run', 'build'] })),
          // subagent-core 还有 build:bundle（对齐 ci.yml Build dist packages 步）
          { label: 'subagent-core build:bundle', cmd: 'pnpm', args: ['--filter', '@zhushanwen/subagent-core', 'run', 'build:bundle'] },
          nodeCmd('scripts/check-publish-surface.mjs'),
        ],
      },
    })
  }

  const results = entries.map((e) => runOneCheck(e, runner))
  const failed = results.filter((r) => r.code !== 0)
  return {
    ok: failed.length === 0,
    toolError: null,
    total: results.length,
    failedCount: failed.length,
    failed,
  }
}

export function formatPreCiReport(res) {
  if (res.toolError) return `${PRE_GATE_JSON_PREFIX}${JSON.stringify({ kind: 'tool-error', message: res.toolError })}`
  if (res.ok) return `ci-pre-gate 全绿：${res.total} 个检查组全部通过（含 CI Invariants 全仓守卫、holder/main 等 5 处 typecheck、4 族守卫测试、compat judge；publish-surface 按 package.json/tsup diff 触发）`
  const lines = [`ci-pre-gate 红：${res.failedCount}/${res.total} 个检查组失败——以下为全部失败明细（一次修完再重跑）：`]
  for (const f of res.failed) {
    lines.push(`- [${f.ciKeys.join(', ') || f.label}] ${f.label} (${f.details.join('；')})`)
    for (const l of (f.excerpt || '').split('\n').slice(-12)) lines.push(`    ${l.slice(0, 200)}`)
  }
  const summaryJson = {
    kind: 'pre-ci-gate-failure',
    total: res.total,
    failedCount: res.failedCount,
    failed: res.failed.map((f) => ({ label: f.label, ciKeys: f.ciKeys, details: f.details, excerpt: f.excerpt })),
  }
  const head = lines.length > 70 ? [...lines.slice(0, 70), '（文本摘要从略，完整失败明细见末行 JSON）'] : lines
  return [...head, `${PRE_GATE_JSON_PREFIX}${JSON.stringify(summaryJson)}`].join('\n')
}

function main(argv) {
  const parsed = parseArgs(argv)
  if (!parsed.ok) {
    console.error(parsed.error)
    process.exit(2)
  }
  const res = runPreCiChecks({ base: parsed.base })
  if (res.toolError) {
    console.error(res.toolError)
    process.exit(2)
  }
  if (!parsed.json || !res.ok) console.log(formatPreCiReport(res))
  else console.log(JSON.stringify({ ok: res.ok, total: res.total }))
  process.exit(res.ok ? 0 : 1)
}

const isMain = Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
if (isMain) main(process.argv.slice(2))
