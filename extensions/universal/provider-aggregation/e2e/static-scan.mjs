#!/usr/bin/env node
/**
 * static-scan.mjs —— 守望静态扫描探针（轻量；无真机路径——证的是「源码里没有/只有」）：
 *   no-timers           P1：扩展进程源码（src/ 除 quota-watch/cli/）零 setTimeout /
 *                       setInterval / fs.watch（ADR-0190；CLI 独立进程的轮询是允许形态）
 *   engine-core-imports P2：引擎内核 import 清单不含 runtime 日志模块与 @taiji/shared/paths
 *                       （G7 收编后的内核纯度；('@taiji/shared' 裸根值依赖由 CLI 构建别名
 *                       钉到 quota-types.ts，此处核其词表）
 *   data-dir-guard      P5：探针与测试的数据目录只来自 mkdtemp / 测试工厂
 *   no-skill-cli-path   P6：扩展源码与构建配置不含 quota-wait 技能目录路径引用（G7 依赖消灭）
 * 用法：node extensions/universal/provider-aggregation/e2e/static-scan.mjs <check>
 */
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = existsSync(join(process.cwd(), 'scripts', 'bundle-extensions.mjs'))
  ? process.cwd()
  : resolve(dirname(fileURLToPath(import.meta.url)), '../../../..')
const EXT_SRC = join(REPO_ROOT, 'extensions/universal/provider-aggregation/src')
const EXT_ASSETS = join(REPO_ROOT, 'extensions/universal/provider-aggregation/assets')
const E2E_DIR = join(REPO_ROOT, 'extensions/universal/provider-aggregation/e2e')
const ENGINE_DIR = join(REPO_ROOT, 'packages/runtime/src/services/quota-providers')
const BUILD_SCRIPTS = [
  'scripts/bundle-extensions.mjs',
  'scripts/lib/staged-asset-dirs.mjs',
  'scripts/verify-staged-extensions.mjs',
].map((p) => join(REPO_ROOT, p))

const fail = (msg) => { console.error(`[static-scan] FAIL: ${msg}`); process.exit(1) }

function walk(dir, skip = new Set()) {
  const out = []
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    let stat
    try { stat = readdirSync(p) ; out.push(...walk(p)) } catch { out.push(p) }
  }
  return out
}

/** 源文件集合（.ts；跳过 CLI 目录——独立进程形态的轮询是允许形态）。 */
function extensionSourceFiles() {
  return walk(EXT_SRC).filter((f) => f.endsWith('.ts') && !f.includes(`${'quota-watch'}${sep()}cli`))
}
function sep() { return '/' }

function readAll(files) {
  return files.map((f) => ({ file: f, text: readFileSync(f, 'utf8') }))
}

/** P1 no-timers */
function scanNoTimers() {
  const stripComments = (text) => text.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n')
  const hits = []
  for (const { file, text } of readAll(extensionSourceFiles())) {
    const code = stripComments(text)
    if (/\bsetTimeout\b/.test(code)) hits.push(`${file}: setTimeout`)
    if (/\bsetInterval\b/.test(code)) hits.push(`${file}: setInterval`)
    if (/fs\.watch|watchFile|FSWatcher/.test(code)) hits.push(`${file}: fs.watch 族`)
  }
  if (hits.length > 0) fail(`extension sources contain timers/watchers (ADR-0190):\n${hits.join('\n')}`)
  console.log('no-timers: ok（扩展进程源码零 setTimeout / setInterval / fs.watch）')
}

/** P2 engine-core-imports：引擎内核（CLI 构建入图四文件）import 词表核查。 */
function scanEngineCoreImports() {
  const files = ['types.ts', 'declarative-engine.ts', 'declarative-fetch.ts', 'header-froms.ts'].map((f) => join(ENGINE_DIR, f))
  const banned = [
    { pattern: /from\s+['"][^'']*infra\/logger/, label: 'runtime logger 模块' },
    { pattern: /from\s+['"]@taiji\/shared\/paths/, label: '@taiji/shared/paths（数据目录准入检查）' },
  ]
  const hits = []
  for (const { file, text } of readAll(files)) {
    const code = text.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n')
    for (const { pattern, label } of banned) {
      if (pattern.test(code)) hits.push(`${file}: ${label}`)
    }
  }
  if (hits.length > 0) fail(`engine core imports banned modules:\n${hits.join('\n')}`)
  // 裸根 @taiji/shared 的值依赖白名单：只能出现 normalizeCookieHeader / extractQuotaWorkspaceId
  //（CLI 构建以 alias 钉到 shared quota-types.ts 纯模块——多出新值依赖即需扩白名单并同步 alias）
  const allowedBareRootValues = ['normalizeCookieHeader', 'extractQuotaWorkspaceId']
  for (const { file, text } of readAll(files)) {
    const code = text.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n')
    for (const m of code.matchAll(/import\s+\{([^}]+)\}\s+from\s+['"]@taiji\/shared['"]/g)) {
      for (const name of m[1].split(',').map((s) => s.trim().replace(/^type\s+/, '')).filter(Boolean)) {
        if (!allowedBareRootValues.includes(name)) fail(`engine core adds a new bare-root @taiji/shared value import: ${name} (${file})——CLI 构建别名需同步扩表`)
      }
    }
  }
  console.log('engine-core-clean: ok（引擎内核 import 无 runtime 日志 / shared paths，裸根值依赖在白名单内）')
}

/** P5 data-dir-guard：探针只用 mkdtemp 临时目录；vitest 配置经 taijiTestConfig 工厂。 */
function scanDataDirGuard() {
  // 只扫真跑数据的探针（run-*）；static-scan 自身的检查模式字符串不是写点
  const probeFiles = readdirSync(E2E_DIR).filter((f) => f.endsWith('.mjs') && f.startsWith('run-')).map((f) => join(E2E_DIR, f))
  const libFiles = readdirSync(join(E2E_DIR, 'lib')).filter((f) => f.endsWith('.mjs')).map((f) => join(E2E_DIR, 'lib', f))
  for (const { file, text } of readAll([...probeFiles, ...libFiles])) {
    if (text.includes('getSessionsDir') || text.includes('getDataDir(')) fail(`${file} 引用了共享推导路径（禁触真实数据目录）`)
  }
  // 写点合法性三形态：mkdtemp 自建自删（run-cli/run-arm）/ tmpdir 树 / dev 实例数据目录
  //（~/.taiji-dev 树内——run-gui 经 dev-instance --data-dir 装配，test-guard fs-guard
  // 白名单覆盖该树；homedir() 动态推导，无本机绝对路径入仓）
  const writesToTmp = readAll([...probeFiles, ...libFiles]).every(({ file, text }) =>
    !text.includes('writeFileSync') || text.includes('mkdtempSync') || text.includes('tmpdir') || text.includes('.taiji-dev'))
  if (!writesToTmp) fail('probe writes outside mkdtemp dirs')
  const vitestConfig = readFileSync(join(REPO_ROOT, 'extensions/universal/provider-aggregation/vitest.config.ts'), 'utf8')
  if (!vitestConfig.includes('taijiTestConfig')) fail('extension vitest config bypasses taijiTestConfig factory')
  console.log('data-dir-guard: ok（探针 mkdtemp 自建自删；vitest 经 taijiTestConfig 工厂）')
}

/** P6 no-skill-cli-path：G7 并入后扩展与构建配置不得引用 quota-wait 技能目录。 */
function scanNoSkillCliPath() {
  // 范围 = 扩展 src 全量（含 quota-watch/cli——CLI 已收编进包，同样不得残留技能目录
  // 依赖；no-timers 对 CLI 的豁免只针对定时器形态）+ assets + e2e 探针 + 构建脚本
  const files = [
    ...readAll(walk(EXT_SRC).filter((f) => f.endsWith('.ts'))),
    ...readAll(walk(EXT_ASSETS)),
    ...readAll(walk(E2E_DIR).filter((f) => f.endsWith('.mjs'))),
    ...readAll(BUILD_SCRIPTS),
  ]
  const hits = []
  for (const { file, text } of files) {
    const code = text.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n')
    if (/\.agents\/skills\/quota-wait/.test(code)) hits.push(`${file}: 技能目录路径引用`)
    if (/quota-wait\.mjs/.test(code)) hits.push(`${file}: 技能 CLI 副本引用`)
  }
  if (hits.length > 0) fail(`quota-wait skill path references found:\n${hits.join('\n')}`)
  console.log('no-skill-cli-ref: ok（扩展源码与构建配置零技能目录路径引用）')
}

const check = process.argv[2]
const checks = { 'no-timers': scanNoTimers, 'engine-core-imports': scanEngineCoreImports, 'data-dir-guard': scanDataDirGuard, 'no-skill-cli-path': scanNoSkillCliPath }
if (check === undefined || checks[check] === undefined) {
  console.error(`usage: static-scan.mjs <${Object.keys(checks).join(' | ')}>`)
  process.exit(1)
}
checks[check]()
