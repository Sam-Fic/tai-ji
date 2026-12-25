#!/usr/bin/env node
/**
 * gate-receipts.mjs —— G2-2 原子门禁凭证协议（Head-Receipt Protocol）单源读写库 + CLI。
 *
 * 协议来源：docs/design/high-time-consume-tasks-optimization-and-guardrails.md §5.2 G2-2
 * （工程任务书 = .tmp/g2-2-receipt-impl-plan.md §3 契约，与规格冲突以规格为准）。
 * 门脚本通过时自己写一张收据 `<skillDataDir('pr-review', root)>/receipts/<gate>.receipt.json`
 *（tmp + rename 原子写），任何消费者跑同一道门前先验收据：六要素（headCommit / baseCommit /
 * worktreeClean / envSignature / inputFingerprint / artifactFingerprint）加 mode / argsSignature /
 * verdict / artifactHash 全部全等才复用结论不重跑，任一不等立即 miss 照跑该门。
 *
 * 读侧短路顺序（D-order，任一不等立即返回对应 reason，不算后续指纹——必重跑时不白付哈希成本）：
 *   L0（若提供 --l0-cmd，非零即 l0-fail 且不读收据）→ headCommit → baseCommit → worktreeClean
 *   → mode + argsSignature → verdict === 'pass' → envSignature → artifactHash
 *   → inputFingerprint → artifactFingerprint
 *
 * producedAt 不参与任何判定（ADR-0190：禁止一切墙钟判死 / TTL——收据没有过期概念，凭证
 * 完全基于内容与工作树事实；producedAt 仅作人类审计字段，单测锁定「1970 时间戳仍复用」）。
 *
 * 实现决策（impl-plan §2，对规格未明之处的裁决）：
 * - D-L0：读侧可选前置 --l0-cmd（非零即 miss reason=l0-fail，不读收据）；写侧记录
 *   l0: 'pass' | 'unavailable'。当前无 L0 脚本（G2-5 未落地），调用方不传 → unavailable，
 *   替代防线 = artifactFingerprint 等值（仅 test-suite:builtin-ext-bundle 非空）。G2-5 落地后
 *   经 --l0-cmd 接入，不改协议。
 * - D-dirty：write 在脏树（git status --porcelain 非空，含 untracked）不落盘（CLI exit 3）——
 *   写一张永不复用的收据只会误导；读侧当前脏树 → worktree-dirty miss。
 * - D-inputs：typecheck:<pkg> / lint 的 inputFingerprint 不含调用它的外层脚本（quality-gates.mjs
 *   / pr-pre-merge.sh 不在清单），使两处产出的同键收据真正互通（规格「指纹范围收窄」优先）。
 * - D-base：base 相关门 baseCommit = `git merge-base <baseRef> HEAD`（40 hex，调用方传
 *   --base-ref）；base 无关门恒 null，写侧传了 --base-ref / 读侧给了 --base-ref 都判 miss。
 *
 * 谁消费：
 *   - 写侧：scripts/quality-gates.mjs（typecheck:* / test-suite:* 门 PASS 后）、
 *     scripts/pr-pre-merge.sh（typecheck/lint 子收据 + pr-pre-merge 复合收据）、
 *     coverage-gate.py / metrics-gate.py / test-growth-gate.mjs（各自 PASS 后）。
 *   - 读侧：同上各门执行前 checkReceipt（复用即跳过实跑）；pre-merge-check.sh 对 lint。
 *   - 外层 workflow / 人：`node scripts/gate-receipts.mjs write|check --gate <key> ... --json`。
 *
 * 维护纪律：
 *   - 原子键、base 相关性、输入清单与主产物绑定的唯一 SSOT = 本文件 RECEIPT_GATE_SPECS
 *     （新增门先改这里，再在 test-guard/receipt-env-keys.json 补该门 env 键集——漏补由单测红灯）。
 *   - envSignature 键集 SSOT = test-guard/receipt-env-keys.json（本文件不持有键集字面量，
 *     通配键 typecheck:* / test-suite:* 按前缀解析、精确键优先）。
 *   - 宿主剥离键 HOST_ONLY_ENV_KEYS 与 scripts/quality-gates.mjs 的同名常量同清单
 *     （单一登记处 = test-guard/host-strip-env-keys.json；对账由单测锁定逐项相等，
 *     改任一侧须同批，否则 envSignature 口径漂移 → 收据假复用 / 假失效）。
 *   - 规则对账全部收敛在 scripts/__tests__/gate-receipts.test.mjs。
 */

import { createHash } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, globSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { pathToFileURL } from 'node:url'
import { skillDataDir } from './skill-data-dir.mjs'

/** 收据 schema 版本（判定字段集合变化时 bump；读侧只认本版本形态） */
const RECEIPT_SCHEMA_VERSION = 1

/** env 键集登记表路径（相对仓根；单一 SSOT，本文件不持有键集字面量） */
const ENV_KEYS_REGISTRY_REL = join('test-guard', 'receipt-env-keys.json')

/**
 * 宿主注入、子进程必剥 env 键（与 scripts/quality-gates.mjs HOST_ONLY_ENV_KEYS 同清单；
 * 单一登记处 = test-guard/host-strip-env-keys.json，对账由单测锁定逐项相等）。
 * envSignature 采样前剥离：这些键标识「运行者进程身份」，同一门在宿主 shell 与手工
 * shell 里跑必须产出同一 envSignature，否则收据永远假失效。
 */
export const HOST_ONLY_ENV_KEYS = ['TAIJI_AGENT_SUBAGENT', 'TAIJI_PI_HOLDER_SOCKET', 'TAIJI_AGENT_PI_EXECUTABLE']

/**
 * test-growth 门输入里的共享收集输入六文件（照抄 scripts/test-growth-gate.mjs
 * SHARED_INPUT_FILES；对账由单测锁定：读该文件源文本断言六路径都在其数组字面量里）。
 */
export const TEST_GROWTH_SHARED_INPUT_FILES = [
  'docs/testing/domain-map.json',
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'tsconfig.base.json',
  'vitest.config.ts',
]

/** typecheck:* 门共享的两项输入（D-inputs：不含外层调用脚本，两处写方互通） */
const TYPECHECK_SHARED_INPUTS = ['tsconfig.base.json', 'node_modules/.modules.yaml']

/** test-suite 诸门共享的三项输入（test-suites.mjs + quality-gates.mjs + 依赖布局） */
const TEST_SUITE_BASE_INPUTS = ['scripts/test-suites.mjs', 'scripts/quality-gates.mjs', 'node_modules/.modules.yaml']

/**
 * 原子键常量表（代码 SSOT；规格 §5.2 G2-2 按门输入清单表的代码形态）。
 * 字段：baseRelevant（base 相关门要求 40 位 merge-base 全等）、modes（该门合法 mode 值）、
 * inputs（inputFingerprint 清单，相对仓根；`/**` 结尾 = 目录递归 glob，含 `*` = glob 展开，
 * `pr-review:` 前缀 = 相对 pr-review 目录的产物输入）、modeInputs（特定 mode 追加输入）、
 * artifactRel（主产物相对 pr-review 目录，null = 无主产物）、artifactGlobs（gitignored
 * 产物集指纹的相对仓根 glob，空数组 = 空集指纹）。
 */
export const RECEIPT_GATE_SPECS = {
  'typecheck:extensions': { baseRelevant: false, modes: ['full'], inputs: ['extensions/tsconfig.json', ...TYPECHECK_SHARED_INPUTS], artifactRel: null, artifactGlobs: [] },
  'typecheck:extension-protocol': { baseRelevant: false, modes: ['full'], inputs: ['packages/extension-protocol/tsconfig.json', ...TYPECHECK_SHARED_INPUTS], artifactRel: null, artifactGlobs: [] },
  'typecheck:runtime': { baseRelevant: false, modes: ['full'], inputs: ['packages/runtime/tsconfig.json', ...TYPECHECK_SHARED_INPUTS], artifactRel: null, artifactGlobs: [] },
  'typecheck:renderer': { baseRelevant: false, modes: ['full'], inputs: ['packages/renderer/tsconfig.json', ...TYPECHECK_SHARED_INPUTS], artifactRel: null, artifactGlobs: [] },
  'typecheck:renderer-tests': { baseRelevant: false, modes: ['full'], inputs: ['packages/renderer/tsconfig.typecheck-test.json', ...TYPECHECK_SHARED_INPUTS], artifactRel: null, artifactGlobs: [] },
  'typecheck:mobile-renderer': { baseRelevant: false, modes: ['full'], inputs: ['packages/mobile-renderer/tsconfig.json', ...TYPECHECK_SHARED_INPUTS], artifactRel: null, artifactGlobs: [] },
  'typecheck:builtin-plugins': { baseRelevant: false, modes: ['full'], inputs: ['apps/electron/resources/plugins/tsconfig.json', ...TYPECHECK_SHARED_INPUTS], artifactRel: null, artifactGlobs: [] },
  'typecheck:shared': { baseRelevant: false, modes: ['full'], inputs: ['packages/shared/tsconfig.json', ...TYPECHECK_SHARED_INPUTS], artifactRel: null, artifactGlobs: [] },
  'typecheck:core': { baseRelevant: false, modes: ['full'], inputs: ['packages/core/tsconfig.json', ...TYPECHECK_SHARED_INPUTS], artifactRel: null, artifactGlobs: [] },
  'typecheck:state-machine': { baseRelevant: false, modes: ['full'], inputs: ['packages/state-machine/tsconfig.json', ...TYPECHECK_SHARED_INPUTS], artifactRel: null, artifactGlobs: [] },
  'typecheck:quota-fetchers': { baseRelevant: false, modes: ['full'], inputs: ['packages/quota-fetchers/tsconfig.json', ...TYPECHECK_SHARED_INPUTS], artifactRel: null, artifactGlobs: [] },
  // lint：eslint.config.* 是根目录一层 glob；taste-lint/** 递归（规则本体变化必须击穿收据）
  'lint': { baseRelevant: false, modes: ['full'], inputs: ['eslint.config.*', 'taste-lint/**', ...TYPECHECK_SHARED_INPUTS], artifactRel: null, artifactGlobs: [] },
  'test-suite:taste-lint': { baseRelevant: false, modes: ['full'], inputs: [...TEST_SUITE_BASE_INPUTS], artifactRel: null, artifactGlobs: [] },
  'test-suite:resources-plugins': { baseRelevant: false, modes: ['full'], inputs: [...TEST_SUITE_BASE_INPUTS], artifactRel: null, artifactGlobs: [] },
  // builtin-ext-bundle 绑定 staged 产物集指纹（D-L0 的替代防线：G2-5 落地前唯一捕捉产物漂移的要素）
  'test-suite:builtin-ext-bundle': {
    baseRelevant: false,
    modes: ['full'],
    inputs: [...TEST_SUITE_BASE_INPUTS, 'scripts/bundle-extensions.mjs'],
    artifactRel: null,
    artifactGlobs: ['apps/electron/resources/extensions/**', 'apps/electron/resources/engines/**'],
  },
  // scripts-guards：直扫 .agents 脱离 git 的 skill 实体与仓内 workflow 产物（旧
  // .agents/workflows/{*.js,src/*.shared.ts} 已迁入仓内 scripts/workflows 与
  // packages/subagent-core/workflows/project-src）；规格的 .agents/skills/**/*.{sh,mjs,ts,js}
  // 展开为四条后缀 glob（fs.globSync 不支持 brace）；不含 .md——verify-taiji 单目录 6.1MB
  // 文档会让凭证频繁击穿（规格「指纹范围收窄」）
  'test-suite:scripts-guards': {
    baseRelevant: false,
    modes: ['full'],
    inputs: [
      ...TEST_SUITE_BASE_INPUTS,
      'scripts/workflows/*.js',
      'packages/subagent-core/workflows/*.js',
      'packages/subagent-core/workflows/project-src/*.shared.ts',
      '.agents/skills/**/*.sh',
      '.agents/skills/**/*.mjs',
      '.agents/skills/**/*.ts',
      '.agents/skills/**/*.js',
    ],
    artifactRel: null,
    artifactGlobs: [],
  },
  'coverage': {
    baseRelevant: true,
    modes: ['full'],
    inputs: [
      '.agents/skills/pr-cr-fix/scripts/coverage-gate.py',
      'extension-dependencies.json',
      'test-guard/**',
      'docs/testing/domain-map.json',
      'scripts/coverage-file-exempt.json',
      'node_modules/.modules.yaml',
    ],
    artifactRel: 'coverage.json',
    artifactGlobs: [],
  },
  // metrics 依赖 coverage 门产物（pr-review:coverage.json）——上游收据失效即下游必 miss
  'metrics': {
    baseRelevant: true,
    modes: ['full'],
    inputs: ['.agents/skills/pr-cr-fix/scripts/metrics-gate.py', '.fallowrc.json', 'pr-review:coverage.json', 'node_modules/.modules.yaml'],
    artifactRel: 'metrics.json',
    artifactGlobs: [],
  },
  'test-growth': {
    baseRelevant: true,
    modes: ['gate'],
    inputs: ['scripts/test-growth-gate.mjs', 'scripts/test-growth-snapshot.json', ...TEST_GROWTH_SHARED_INPUT_FILES, 'test-guard/**', 'node_modules/.modules.yaml'],
    // growth-result.json 主产物待 G2-5 波次建立，暂无主产物（artifactHash: null）
    artifactRel: null,
    artifactGlobs: [],
  },
  // pr-pre-merge 复合收据：三模式均 base 相关（全模式无条件跑 check_changeset 透传 base）；
  // test-result 模式额外绑定注入的 coverage.json（modeInputs）。写侧 args 契约（登记处，
  // 写方 = pr-pre-merge.sh 复合收据 write 调用）：固定三对 --arg（mode / skipBuild /
  // testResult）——testResult 是 --test-result 注入值（PASS/FAIL，其余模式空串），必须入
  // argsSignature 使同 head/env/coverage 下不同注入值互不可复用；读侧波次接线时须传同一组
  'pr-pre-merge': {
    baseRelevant: true,
    modes: ['default', 'skip-tests', 'test-result'],
    inputs: ['scripts/pr-pre-merge.sh', 'tsconfig.base.json', 'node_modules/.modules.yaml'],
    modeInputs: { 'test-result': ['pr-review:coverage.json'] },
    artifactRel: 'premerge-result.json',
    artifactGlobs: [],
  },
}

/** 伪 env 键（不是环境变量，envSignature 采样时由本模块计算；出现于登记表键集才参与） */
const PSEUDO_ENV_KEYS = new Set(['nodeVersion', 'pnpmVersion', 'machineClass'])

const HEX40_RE = /^[0-9a-f]{40}$/
const HEX64_RE = /^[0-9a-f]{64}$/


/**
 * 相对仓根的 glob 展开 → 已排序的相对文件路径列表。
 * 支持 `**`（跨层递归）与 `*`（单段通配）两种语法（本模块模式表封闭集，规格限定）。
 * 只返回文件（目录条目以 Dirent.isFile 过滤）。fs.globSync 需要 Node ≥22，
 * 仓库 engines 声明 node>=24，恒可用；触达不可用错误说明运行了不受支持的 node。
 */
function expandGlobPattern(rootAbs, pattern) {
  if (typeof globSync !== 'function') {
    throw new Error(`fs.globSync 不可用（当前 node ${process.version}）：本模块 glob 展开依赖 Node ≥22，恢复动作：升级 node 至 engines 声明版本`)
  }
  const out = []
  for (const d of globSync(pattern, { cwd: rootAbs, withFileTypes: true })) {
    if (!d.isFile()) continue
    const parent = d.parentPath ?? d.path
    out.push(relative(rootAbs, join(parent, d.name)))
  }
  return out.sort()
}

/**
 * 组装生产 deps（测试注入点：writeReceipt / checkReceipt 的全部 IO 经 deps）。
 * deps = { root, env, now, git, sha256, hashFile, listFiles, readJson, writeAtomic,
 *          skillDataDir, exists, hostOnlyEnvKeys, run, getMachineClass }
 */
export function createReceiptDeps(cwd = process.cwd()) {
  const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  return {
    root,
    env: process.env,
    now: () => Date.now(),
    git: (args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }),
    sha256: (bytes) => createHash('sha256').update(bytes).digest('hex'),
    hashFile: (abs) => createHash('sha256').update(readFileSync(abs)).digest('hex'),
    listFiles: (patterns) => {
      const all = new Set()
      for (const p of patterns) for (const rel of expandGlobPattern(root, p)) all.add(rel)
      return [...all].sort()
    },
    readJson: (abs) => {
      try {
        return JSON.parse(readFileSync(abs, 'utf8'))
      } catch {
        return null
      }
    },
    // tmp + rename 原子写（收据半写状态不可见）；tmp 名带 pid 防并发写同门串扰
    writeAtomic: (abs, content) => {
      mkdirSync(dirname(abs), { recursive: true })
      const tmp = `${abs}.tmp-${process.pid}`
      writeFileSync(tmp, content, 'utf8')
      renameSync(tmp, abs)
    },
    skillDataDir,
    exists: (abs) => existsSync(abs),
    hostOnlyEnvKeys: HOST_ONLY_ENV_KEYS,
    // L0 前置命令执行体（--l0-cmd 是整条 shell 命令串，bash -c 承载）
    run: (cmd) => {
      const r = spawnSync('bash', ['-c', cmd], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
      return r.status ?? 1
    },
    // machineClass 与 test-growth-gate 同源（sysctl hw.model 原值）：标定口径绑 macOS 标定机，
    // 不做跨平台分支——sysctl 不可用的环境归 unknown，与 test-growth 在该环境的 SKIP 同向
    getMachineClass: () => {
      try {
        return execFileSync('sysctl', ['-n', 'hw.model'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
      } catch {
        return 'unknown'
      }
    },
  }
}

/** 收据目录：<skillDataDir('pr-review', root)>/receipts */
export function receiptsDir(deps) {
  return join(deps.skillDataDir('pr-review', deps.root), 'receipts')
}

function receiptPathFor(deps, gate) {
  return join(receiptsDir(deps), `${gate}.receipt.json`)
}

/** env 键集解析：精确键优先，其次通配键（`xxx:*` 前缀）并集；无命中 fail-visible（登记表漂移） */
function resolveEnvKeys(registry, gate) {
  const gates = registry && typeof registry === 'object' ? registry.gates : null
  if (!gates) {
    throw new Error(`env 键集登记表缺失或损坏：${ENV_KEYS_REGISTRY_REL}（恢复动作：恢复该文件的 gates 表，键集见 impl-plan §3.4）`)
  }
  if (Array.isArray(gates[gate])) return [...gates[gate]]
  const hits = new Set()
  let matched = false
  for (const [key, keys] of Object.entries(gates)) {
    if (key.endsWith('*') && gate.startsWith(key.slice(0, -1))) {
      matched = true
      for (const k of keys) hits.add(k)
    }
  }
  if (!matched) {
    throw new Error(`env 键集登记表缺门 "${gate}"：${ENV_KEYS_REGISTRY_REL} 的 gates 无精确键也无通配键命中（恢复动作：新增门时在该表同批登记键集）`)
  }
  return [...hits]
}

/** 伪键取值（envSignature 键集内出现才采样） */
function pseudoEnvValue(deps, key) {
  if (key === 'nodeVersion') return process.version
  if (key === 'pnpmVersion') {
    const pkg = deps.readJson(join(deps.root, 'package.json'))
    const pm = pkg && typeof pkg.packageManager === 'string' ? pkg.packageManager : ''
    const at = pm.indexOf('@')
    return at >= 0 ? pm.slice(at + 1) : 'unknown'
  }
  if (key === 'machineClass') return deps.getMachineClass()
  return undefined
}

/**
 * envSignature：键集（剥离宿主键后采样）+ 伪键的 `KEY=VALUE` 排序串的 sha256。
 * 同一门在宿主 shell / 手工 shell / CI 里跑必须同值——宿主身份键（HOST_ONLY）剥离是前提。
 */
export function computeEnvSignature(deps, gate) {
  const keys = resolveEnvKeys(readRegistry(deps), gate)
  const stripped = {}
  for (const k of Object.keys(deps.env || {})) {
    if (!deps.hostOnlyEnvKeys.includes(k)) stripped[k] = deps.env[k]
  }
  const lines = []
  for (const key of [...keys].sort()) {
    const value = PSEUDO_ENV_KEYS.has(key) ? pseudoEnvValue(deps, key) : stripped[key]
    if (value === undefined || value === null) continue // 键集内 env 未设置 → 不进串（设置与否本身参与判定）
    lines.push(`${key}=${value}`)
  }
  return deps.sha256(lines.join('\n'))
}

function readRegistry(deps) {
  const registry = deps.readJson(join(deps.root, ENV_KEYS_REGISTRY_REL))
  if (!registry || typeof registry !== 'object' || !registry.gates) {
    throw new Error(`env 键集登记表缺失或损坏：${ENV_KEYS_REGISTRY_REL}（恢复动作：恢复该文件；键集 SSOT 不允许旁路采样）`)
  }
  return registry
}

/**
 * argsSignature：`--arg k=v` 多对按 key 排序拼 `k=v;` 串后 sha256（参数顺序无关）。
 * args = Record<string, string>；空 args → 空串的 sha256（与「未传参」等价）。
 */
function computeArgsSignature(deps, args) {
  const entries = Object.entries(args || {})
  const normalized = entries
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v};`)
    .join('')
  return deps.sha256(normalized)
}

/**
 * inputFingerprint：规格清单逐项 `<rel>:<sha256|missing>`（精确文件缺失记 missing），
 * 目录/glob 条目按展开后的文件集哈希，全部条目按 rel 排序去重后整体 sha256。
 * mode 相关输入（modeInputs，如 pr-pre-merge test-result 注入的 coverage.json）按当前 mode 追加。
 */
export function computeInputFingerprint(deps, gate, mode = 'full') {
  const spec = RECEIPT_GATE_SPECS[gate]
  if (!spec) throw new Error(`未知门 "${gate}"（合法键见 RECEIPT_GATE_SPECS）`)
  const entries = [...spec.inputs, ...((spec.modeInputs && spec.modeInputs[mode]) || [])]
  const relByAbs = new Map() // 指纹串内的 rel 表示名 → 仓根/目录相对 abs
  for (const entry of entries) {
    if (entry.startsWith('pr-review:')) {
      // pr-review: 前缀 = 相对 pr-review 目录的产物输入（指纹标签保留前缀原文）
      const rel = entry.slice('pr-review:'.length)
      relByAbs.set(entry, join(deps.skillDataDir('pr-review', deps.root), rel))
    } else if (entry.includes('*')) {
      // glob 条目（含 /** 目录递归）：仓根相对展开，rel 即指纹标签
      for (const rel of deps.listFiles([entry])) {
        relByAbs.set(rel, join(deps.root, rel))
      }
    } else {
      relByAbs.set(entry, join(deps.root, entry))
    }
  }
  const lines = []
  for (const [label, abs] of [...relByAbs.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
    let hash = 'missing'
    if (deps.exists(abs)) {
      try {
        hash = deps.hashFile(abs)
      } catch {
        hash = 'missing' // 读失败（权限/竞态删除）按缺失口径，不抛——指纹等值判定是唯一消费
      }
    }
    lines.push(`${label}:${hash}`)
  }
  return deps.sha256(lines.join('\n'))
}

/**
 * artifactFingerprint：门绑定的 gitignored 产物集（artifactGlobs 展开 → `<rel>:<sha256>`
 * 排序串）的 sha256；集合为空 = 空串的 sha256（与「有集」恒不等）。
 */
function computeArtifactFingerprint(deps, gate) {
  const spec = RECEIPT_GATE_SPECS[gate]
  if (!spec) throw new Error(`未知门 "${gate}"（合法键见 RECEIPT_GATE_SPECS）`)
  const rels = spec.artifactGlobs.length > 0 ? deps.listFiles(spec.artifactGlobs) : []
  const lines = []
  for (const rel of rels) {
    let hash = 'missing'
    try {
      hash = deps.hashFile(join(deps.root, rel))
    } catch {
      hash = 'missing'
    }
    lines.push(`${rel}:${hash}`)
  }
  return deps.sha256(lines.join('\n'))
}

/** baseCommit 解析：相关门必须传 baseRef（merge-base 40 hex）；无关门必须不传（恒 null） */
function resolveBaseCommit(deps, spec, gate, baseRef) {
  if (spec.baseRelevant) {
    if (!baseRef) {
      return { error: { ok: false, reason: 'base-ref-required', detail: `门 "${gate}" 是 base 相关门，必须传 --base-ref <ref>（merge-base 锚定比较基线）` } }
    }
    let out
    try {
      out = deps.git(['merge-base', baseRef, 'HEAD'])
    } catch (e) {
      throw new Error(`git merge-base ${baseRef} HEAD 失败：${e.message}（恢复动作：确认 baseRef 存在于本仓，如 git rev-parse --verify ${baseRef}）`)
    }
    const baseCommit = String(out).trim()
    if (!HEX40_RE.test(baseCommit)) {
      throw new Error(`git merge-base 输出非 40 位 hex（"${baseCommit}"）：git 版本或 ref 异常，恢复动作：git merge-base 手工核对`)
    }
    return { baseCommit }
  }
  if (baseRef) {
    return { error: { ok: false, reason: 'base-ref-unexpected', detail: `门 "${gate}" 是 base 无关门（baseCommit 恒 null），去掉 --base-ref 后重试（带 baseRef 的收据读侧永不复用）` } }
  }
  return { baseCommit: null }
}

/** 参数与 mode 的公共校验（write / check 共用）；返回 null = 合法 */
function validateSpecAndMode(gate, mode) {
  const spec = RECEIPT_GATE_SPECS[gate]
  if (!spec) return { ok: false, reason: 'unknown-gate', detail: `未知门 "${gate}"（合法键见 scripts/gate-receipts.mjs RECEIPT_GATE_SPECS）` }
  if (!spec.modes.includes(mode)) {
    return { ok: false, reason: 'invalid-mode', detail: `门 "${gate}" 的 mode 必须是 ${spec.modes.join(' | ')}，收到 "${mode}"` }
  }
  return null
}

/**
 * 写收据（门 PASS 后调用）。脏树（D-dirty）与 L0 失败（D-L0）不落盘；
 * 其余要素全部算完后 tmp + rename 原子落盘。
 * opts = { gate, mode, args, baseRef, artifact, wallSeconds, cpuSeconds, l0Cmd }
 */
export function writeReceipt(deps, opts) {
  const { gate, mode } = opts
  const invalid = validateSpecAndMode(gate, mode)
  if (invalid) return invalid
  const spec = RECEIPT_GATE_SPECS[gate]

  const base = resolveBaseCommit(deps, spec, gate, opts.baseRef)
  if (base.error) return base.error

  // 先采 HEAD 再查脏树：查树与采样之间若发生提交，收据绑的是旧 HEAD，读侧 head-mismatch
  // 必 miss；反序（先查树后采 HEAD）会把新 HEAD 与 clean 绑在一张收据上，而门验证的是旧树。
  const head = String(deps.git(['rev-parse', 'HEAD'])).trim()
  if (!HEX40_RE.test(head)) throw new Error(`git rev-parse HEAD 输出非 40 位 hex（"${head}"）：恢复动作：git rev-parse HEAD 手工核对`)

  // D-dirty：脏树不写（含 untracked）；写一张永不复用的收据只会误导
  let status
  try {
    status = deps.git(['status', '--porcelain'])
  } catch (e) {
    throw new Error(`git status --porcelain 失败：${e.message}（恢复动作：确认 cwd 在 git 仓内）`)
  }
  if (String(status).trim() !== '') {
    return { ok: false, reason: 'worktree-dirty', detail: '工作树有未提交改动（含 untracked）；恢复动作：commit 或清理后重跑' }
  }

  // D-L0：可选前置命令，非零不写
  let l0 = 'unavailable'
  if (opts.l0Cmd) {
    const code = deps.run(opts.l0Cmd)
    if (code !== 0) {
      return { ok: false, reason: 'l0-fail', detail: `L0 命令退出码 ${code}：${opts.l0Cmd}；恢复动作：先修复 L0 报告的产物新鲜度问题` }
    }
    l0 = 'pass'
  }

  // 主产物绑定：spec 声明了主产物的门必须传 --artifact（防弱收据：无 artifactHash 的产物门读侧无法防篡改）
  let artifactHash = null
  if (spec.artifactRel) {
    if (!opts.artifact) {
      return { ok: false, reason: 'artifact-required', detail: `门 "${gate}" 声明主产物 ${spec.artifactRel}，必须传 --artifact <绝对路径>` }
    }
    artifactHash = deps.hashFile(opts.artifact)
  } else if (opts.artifact) {
    return { ok: false, reason: 'artifact-unexpected', detail: `门 "${gate}" 无主产物（artifactRel: null），去掉 --artifact 后重试` }
  }

  const receipt = {
    schemaVersion: RECEIPT_SCHEMA_VERSION,
    gate,
    mode,
    argsSignature: computeArgsSignature(deps, opts.args),
    headCommit: head,
    baseCommit: base.baseCommit,
    worktreeClean: true,
    envSignature: computeEnvSignature(deps, gate),
    inputFingerprint: computeInputFingerprint(deps, gate, mode),
    artifactFingerprint: computeArtifactFingerprint(deps, gate),
    verdict: 'pass',
    artifactHash,
    l0,
    timing: { wallSeconds: Number(opts.wallSeconds) || 0, cpuSeconds: Number(opts.cpuSeconds) || 0 },
    // producedAt 仅审计字段，不参与判定（ADR-0190：无 TTL）
    producedAt: new Date(deps.now()).toISOString(),
  }
  const path = receiptPathFor(deps, gate)
  deps.writeAtomic(path, `${JSON.stringify(receipt, null, 2)}\n`)
  return { ok: true, path, receipt }
}

/**
 * 读侧判定按阶段函数组织（每个阶段返回 miss 对象或 null；顺序即短路顺序，前一阶段 miss 后面
 * 的指纹一律不算）。拆成小函数而不是一个大函数：metrics 门的圈复杂度门限 15，判定链天然多分支。
 */
function stageL0(ctx) {
  if (!ctx.opts.l0Cmd) return null
  // L0 前置（D-L0）：非零即 miss，不读收据（L0 失败时收据完全不可信）
  const code = ctx.deps.run(ctx.opts.l0Cmd)
  if (code !== 0) {
    return { reusable: false, reason: 'l0-fail', detail: `L0 命令退出码 ${code}：${ctx.opts.l0Cmd}；照跑该门` }
  }
  return null
}

/**
 * 收据形态校验（防残缺 / 手改收据走放行通道）：写侧产出的字段集全部在场且类型正确才算
 * 可判定。缺字段的收据一律 miss——例：删掉 artifactHash 字段后替换主产物，若按
 * 「artifactHash !== null 才重算」的字面语义（undefined !== null）仍会重算，但「字段缺失」
 * 本身已是非门脚本写入的证据，不在协议里给它解释空间。
 */
const isSha256 = (v) => typeof v === 'string' && HEX64_RE.test(v)

function shapeFieldsOk(receipt, gate) {
  const isCommit = (v) => typeof v === 'string' && HEX40_RE.test(v)
  return receipt.schemaVersion === RECEIPT_SCHEMA_VERSION
    && receipt.gate === gate
    && typeof receipt.mode === 'string'
    && typeof receipt.verdict === 'string'
    && typeof receipt.worktreeClean === 'boolean'
    && isCommit(receipt.headCommit)
    && (receipt.baseCommit === null || isCommit(receipt.baseCommit))
}

function shapeHashesOk(receipt) {
  return isSha256(receipt.argsSignature)
    && isSha256(receipt.envSignature)
    && isSha256(receipt.inputFingerprint)
    && isSha256(receipt.artifactFingerprint)
    && (receipt.artifactHash === null || isSha256(receipt.artifactHash))
}

function validateReceiptShape(receipt, gate) {
  const ok = shapeFieldsOk(receipt, gate) && shapeHashesOk(receipt)
  if (!ok) {
    return { reusable: false, reason: 'receipt-malformed', detail: `收据形态非法（schemaVersion=${receipt.schemaVersion}，期望 ${RECEIPT_SCHEMA_VERSION}；或字段缺失 / 类型不符）：按无收据处理，照跑该门` }
  }
  return null
}

function stageLoadReceipt(ctx) {
  ctx.path = receiptPathFor(ctx.deps, ctx.opts.gate)
  const receipt = ctx.deps.readJson(ctx.path)
  if (!receipt || typeof receipt !== 'object') {
    return { reusable: false, reason: 'no-receipt', detail: `无收据：${ctx.path}（首次执行，门跑完通过后由写侧落盘）` }
  }
  const malformed = validateReceiptShape(receipt, ctx.opts.gate)
  if (malformed) return malformed
  ctx.receipt = receipt
  return null
}

function stageHead(ctx) {
  const head = String(ctx.deps.git(['rev-parse', 'HEAD'])).trim()
  if (head !== ctx.receipt.headCommit) {
    return { reusable: false, reason: 'head-mismatch', detail: `HEAD ${head.slice(0, 10)} ≠ 收据 ${String(ctx.receipt.headCommit).slice(0, 10)}（有新 commit，照跑该门）` }
  }
  return null
}

/** baseCommit 按门分档：相关门 merge-base 全等；无关门恒 null——当前传了 baseRef 也 miss。 */
function stageBase(ctx) {
  const { deps, opts, spec, receipt } = ctx
  if (spec.baseRelevant) {
    if (!opts.baseRef) {
      return { reusable: false, reason: 'base-mismatch', detail: `门 "${opts.gate}" 是 base 相关门，判定需要 --base-ref <ref>` }
    }
    let currentBase
    try {
      currentBase = String(deps.git(['merge-base', opts.baseRef, 'HEAD'])).trim()
    } catch (e) {
      throw new Error(`git merge-base ${opts.baseRef} HEAD 失败：${e.message}（恢复动作：确认 baseRef 存在）`)
    }
    if (currentBase !== receipt.baseCommit) {
      return { reusable: false, reason: 'base-mismatch', detail: `merge-base(${opts.baseRef}, HEAD) ${currentBase.slice(0, 10)} ≠ 收据 ${String(receipt.baseCommit).slice(0, 10)}（比较基线移动，照跑该门）` }
    }
    return null
  }
  if (receipt.baseCommit !== null || opts.baseRef) {
    return { reusable: false, reason: 'base-mismatch', detail: `base 无关门要求 receipt.baseCommit === null 且当前不传 --base-ref（receipt=${JSON.stringify(receipt.baseCommit)}，baseRef=${opts.baseRef ?? '未传'}）` }
  }
  return null
}

/** worktreeClean：当前脏树或收据非 clean 均 miss。 */
function stageWorktree(ctx) {
  const status = String(ctx.deps.git(['status', '--porcelain']))
  const currentClean = status.trim() === ''
  if (!currentClean || ctx.receipt.worktreeClean !== true) {
    return { reusable: false, reason: 'worktree-dirty', detail: currentClean ? `收据 worktreeClean=${ctx.receipt.worktreeClean}` : '当前工作树有未提交改动（含 untracked）；照跑该门' }
  }
  return null
}

function stageModeAndArgs(ctx) {
  if (ctx.receipt.mode !== ctx.opts.mode) {
    return { reusable: false, reason: 'mode-mismatch', detail: `收据 mode=${ctx.receipt.mode} ≠ 当前 ${ctx.opts.mode}` }
  }
  if (computeArgsSignature(ctx.deps, ctx.opts.args) !== ctx.receipt.argsSignature) {
    return { reusable: false, reason: 'args-mismatch', detail: '影响范围参数（--arg）与收据不一致；照跑该门' }
  }
  return null
}

/** verdict：失败永不复用。 */
function stageVerdict(ctx) {
  if (ctx.receipt.verdict !== 'pass') {
    return { reusable: false, reason: 'verdict-not-pass', detail: `收据 verdict=${ctx.receipt.verdict}（只有 pass 可复用）` }
  }
  return null
}

function stageEnv(ctx) {
  if (computeEnvSignature(ctx.deps, ctx.opts.gate) !== ctx.receipt.envSignature) {
    return { reusable: false, reason: 'env-mismatch', detail: 'env 键集采样值或工具链版本变化；照跑该门' }
  }
  return null
}

/** artifactHash：非 null 时重算主产物内容哈希，防篡改 / 伪造（null = 该门无主产物，形态已校验）。 */
function stageArtifactHash(ctx) {
  const { receipt, spec, deps } = ctx
  if (receipt.artifactHash === null) return null
  if (!spec.artifactRel) {
    return { reusable: false, reason: 'artifact-hash-mismatch', detail: '收据带 artifactHash 但该门无主产物绑定（收据形态异常）' }
  }
  const abs = join(deps.skillDataDir('pr-review', deps.root), spec.artifactRel)
  let actual = null
  if (deps.exists(abs)) {
    try {
      actual = deps.hashFile(abs)
    } catch {
      actual = null
    }
  }
  if (actual !== receipt.artifactHash) {
    return { reusable: false, reason: 'artifact-hash-mismatch', detail: `主产物 ${abs} 缺失或内容变化（防篡改通道）；照跑该门` }
  }
  return null
}

/** 内容指纹放在短路链最后：只在前序廉价判定全过后才支付哈希成本。 */
function stageInputFingerprint(ctx) {
  if (computeInputFingerprint(ctx.deps, ctx.opts.gate, ctx.receipt.mode) !== ctx.receipt.inputFingerprint) {
    return { reusable: false, reason: 'input-mismatch', detail: '门输入清单（脚本/配置/依赖布局）内容变化；照跑该门' }
  }
  return null
}

function stageArtifactFingerprint(ctx) {
  if (computeArtifactFingerprint(ctx.deps, ctx.opts.gate) !== ctx.receipt.artifactFingerprint) {
    return { reusable: false, reason: 'artifact-fingerprint-mismatch', detail: '门绑定的 gitignored 产物集变化；照跑该门' }
  }
  return null
}

/** 短路顺序（D-order）：L0 → head → base → 脏树 → mode/args → verdict → env → artifactHash → input → artifactFingerprint。 */
const CHECK_STAGES = [
  stageL0,
  stageLoadReceipt,
  stageHead,
  stageBase,
  stageWorktree,
  stageModeAndArgs,
  stageVerdict,
  stageEnv,
  stageArtifactHash,
  stageInputFingerprint,
  stageArtifactFingerprint,
]

/**
 * 读收据并判定可复用性（严格按 D-order 短路：任一不等立即 miss，不算后续指纹）。
 * opts = { gate, mode, args, baseRef, l0Cmd }
 */
export function checkReceipt(deps, opts) {
  const invalid = validateSpecAndMode(opts.gate, opts.mode)
  if (invalid) return { reusable: false, ...invalid }
  const ctx = { deps, opts, spec: RECEIPT_GATE_SPECS[opts.gate], receipt: null, path: null }
  for (const stage of CHECK_STAGES) {
    const miss = stage(ctx)
    if (miss) return miss
  }
  return { reusable: true, receipt: ctx.receipt, path: ctx.path }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const HELP = `gate-receipts.mjs —— G2-2 原子门禁凭证协议读写（协议 SSOT：docs/design/high-time-consume-tasks-optimization-and-guardrails.md §5.2 G2-2）

用法：
  node scripts/gate-receipts.mjs write --gate <key> --mode <mode> [--arg k=v]... [--base-ref <ref>] [--artifact <abs>] [--wall <s>] [--cpu <s>] [--l0-cmd "<cmd>"] [--json]
  node scripts/gate-receipts.mjs check --gate <key> --mode <mode> [--arg k=v]... [--base-ref <ref>] [--l0-cmd "<cmd>"] [--json]
  node scripts/gate-receipts.mjs --help

verb 与退出码：
  write   0 = 已写；3 = 脏树或 L0 失败未写（设计内不落盘）；2 = 用法或工具错误
  check   0 = 可复用（--json 时 stdout 含 receipt）；1 = 不可复用（--json 时 stdout 含 reason，照跑该门）；2 = 用法或工具错误

说明：
  --gate      原子键（RECEIPT_GATE_SPECS，如 typecheck:runtime / lint / coverage / pr-pre-merge）
  --mode      该门合法模式（规格表 mode 列：full / gate / default / skip-tests / test-result）
  --arg       影响范围参数（可重复，顺序无关；如 --arg extra-packages=packages/runtime）
  --base-ref  base 相关门必传（merge-base 锚定）；base 无关门禁传
  --artifact  主产物绝对路径（写侧；spec 声明主产物的门必传）
  --l0-cmd    可选 L0 前置命令（非零即 fail：write 不落盘 / check 不读收据）
收据落盘：<skillDataDir('pr-review', root)>/receipts/<gate>.receipt.json（tmp + rename 原子写）`

/** `--arg k=v`：同 key 重复即用法错误（同名参数合并语义未定义，禁止）。 */
function applyArgPair(args, kv) {
  const eq = kv.indexOf('=')
  if (eq <= 0) throw new Error(`--arg 须为 k=v 形态，收到 "${kv}"`)
  const k = kv.slice(0, eq)
  if (k in args) throw new Error(`--arg 重复 key "${k}"（同名参数合并语义未定义，禁止）`)
  args[k] = kv.slice(eq + 1)
}

function validateCliArgs(out) {
  if (!out.gate) throw new Error('缺少 --gate <key>（用法见 --help）')
  if (!out.mode) throw new Error('缺少 --mode <mode>（用法见 --help）')
  if (out.wallSeconds !== undefined && !Number.isFinite(Number(out.wallSeconds))) throw new Error(`--wall 须为数字，收到 "${out.wallSeconds}"`)
  if (out.cpuSeconds !== undefined && !Number.isFinite(Number(out.cpuSeconds))) throw new Error(`--cpu 须为数字，收到 "${out.cpuSeconds}"`)
}

function parseCliArgs(argv) {
  const out = { gate: null, mode: null, args: {}, baseRef: null, artifact: null, wallSeconds: undefined, cpuSeconds: undefined, l0Cmd: null, json: false }
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]
    const next = () => {
      i += 1
      if (i >= argv.length) throw new Error(`flag ${flag} 缺值（用法见 --help）`)
      return argv[i]
    }
    switch (flag) {
      case '--gate': out.gate = next(); break
      case '--mode': out.mode = next(); break
      case '--arg': applyArgPair(out.args, next()); break
      case '--base-ref': out.baseRef = next(); break
      case '--artifact': out.artifact = next(); break
      case '--wall': out.wallSeconds = next(); break
      case '--cpu': out.cpuSeconds = next(); break
      case '--l0-cmd': out.l0Cmd = next(); break
      case '--json': out.json = true; break
      default:
        throw new Error(`未知参数 "${flag}"（用法见 --help）`)
    }
  }
  validateCliArgs(out)
  return out
}

/** 写侧退出码映射：0 已写 / 3 脏树或 L0 失败（设计内不落盘）/ 2 用法或工具错误。 */
function runWriteVerb(cliArgs, result) {
  const emit = (payload, text, toStderr) => {
    if (cliArgs.json) process.stdout.write(`${JSON.stringify(payload)}\n`)
    else (toStderr ? process.stderr : process.stdout).write(`${text}\n`)
  }
  if (result.ok) {
    emit({ ok: true, path: result.path }, `[gate-receipts] 已写收据 ${result.path}`, false)
    return 0
  }
  const { reason, detail } = result
  if (reason === 'worktree-dirty' || reason === 'l0-fail') {
    emit({ ok: false, reason, detail }, `[gate-receipts] 未写收据（${reason}）：${detail}`, true)
    return 3
  }
  emit({ ok: false, reason, detail }, `[gate-receipts] 用法错误（${reason}）：${detail}`, true)
  return 2
}

/** 读侧退出码映射：0 可复用 / 1 不可复用（照跑该门）。 */
function runCheckVerb(cliArgs, result) {
  if (result.reusable) {
    const line = `[gate-receipts] reusable ${cliArgs.gate} (head ${String(result.receipt.headCommit).slice(0, 10)}, producedAt ${result.receipt.producedAt})`
    process.stdout.write(cliArgs.json ? `${JSON.stringify({ reusable: true, receipt: result.receipt })}\n` : `${line}\n`)
    return 0
  }
  const line = `[gate-receipts] miss ${cliArgs.gate} reason=${result.reason}（照跑该门）：${result.detail || ''}`
  process.stdout.write(cliArgs.json ? `${JSON.stringify({ reusable: false, reason: result.reason, detail: result.detail })}\n` : `${line}\n`)
  return 1
}

function runCli(argv) {
  const verb = argv[0]
  if (!verb || verb === '--help' || verb === '-h') {
    process.stdout.write(`${HELP}\n`)
    return 0
  }
  const deps = createReceiptDeps()
  const cliArgs = parseCliArgs(argv.slice(1))
  if (verb === 'write') return runWriteVerb(cliArgs, writeReceipt(deps, cliArgs))
  if (verb === 'check') return runCheckVerb(cliArgs, checkReceipt(deps, cliArgs))
  process.stderr.write(`未知 verb "${verb}"（合法：write | check；用法见 --help）\n`)
  return 2
}

function main(argv) {
  try {
    process.exit(runCli(argv))
  } catch (e) {
    process.stderr.write(`[gate-receipts] 错误：${e.message}\n`)
    process.exit(2)
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
if (isMain) main(process.argv.slice(2))
