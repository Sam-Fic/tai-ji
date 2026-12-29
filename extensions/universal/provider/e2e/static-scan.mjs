#!/usr/bin/env node
/**
 * static-scan.mjs —— 守望静态扫描探针（轻量；无真机路径——证的是「源码里没有/只有」）：
 *   no-timers           P1：扩展进程源码（src/ 除 quota-watch/cli/）零 setTimeout /
 *                       setInterval / fs.watch（ADR-0190；CLI 独立进程的轮询是允许形态）
 *   engine-core-imports P2：能力层引擎内核（@taiji/quota-fetchers，G1 能力下沉后）
 *                       import 清单不含 runtime 日志模块、@taiji/shared/paths 与
 *                       裸根 @taiji/shared（内核纯度；shared 只走子路径纯模块）
 *   cli-package-import  P7：守望 CLI 源码 import 能力层包且零条跨出扩展包目录的相对
 *                       import；扩展源码零处引用 runtime 的 quota-providers 路径；
 *                       能力层包源码零 node:fs（G3 + G7 凭据入参契约）
 *   data-dir-guard      P5：探针与测试的数据目录只来自 mkdtemp / 测试工厂
 *   no-skill-cli-path   P6：扩展源码与构建配置不含 quota-wait 技能目录路径引用（G7 依赖消灭）
 * 用法：node extensions/universal/provider/e2e/static-scan.mjs <check>
 */
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = existsSync(join(process.cwd(), 'scripts', 'bundle-extensions.mjs'))
  ? process.cwd()
  : resolve(dirname(fileURLToPath(import.meta.url)), '../../../..')
const EXT_SRC = join(REPO_ROOT, 'extensions/universal/provider/src')
const EXT_PKG_ROOT = join(REPO_ROOT, 'extensions/universal/provider')
const E2E_DIR = join(REPO_ROOT, 'extensions/universal/provider/e2e')
const ENGINE_DIR = join(REPO_ROOT, 'packages/quota-fetchers/src')
const BUILD_SCRIPTS = [
  'scripts/bundle-extensions.mjs',
  'scripts/lib/staged-asset-dirs.mjs',
  'scripts/verify-staged-extensions.mjs',
].map((p) => join(REPO_ROOT, p))

const fail = (msg) => { console.error(`[static-scan] FAIL: ${msg}`); process.exit(1) }

function walk(dir) {
  const out = []
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    // readdirSync 成功 = 目录（递归）；抛错 = 常规文件（收集）
    try { readdirSync(p) ; out.push(...walk(p)) } catch { out.push(p) }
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

/** P2 engine-core-imports：能力层引擎内核（CLI 构建入图五文件）import 词表核查。 */
function scanEngineCoreImports() {
  const files = ['types.ts', 'declarative-engine.ts', 'declarative-fetch.ts', 'header-froms.ts', 'opendesign.ts'].map((f) => join(ENGINE_DIR, f))
  const banned = [
    { pattern: /from\s+['"][^'']*infra\/logger/, label: 'runtime logger 模块' },
    { pattern: /from\s+['"]@taiji\/shared\/paths/, label: '@taiji/shared/paths（数据目录准入检查）' },
    { pattern: /from\s+['"]@taiji\/shared['"]/, label: '裸根 @taiji/shared（barrel 会连带数据目录准入检查代码，shared 只准走子路径纯模块）' },
  ]
  const hits = []
  for (const { file, text } of readAll(files)) {
    const code = text.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n')
    for (const { pattern, label } of banned) {
      if (pattern.test(code)) hits.push(`${file}: ${label}`)
    }
  }
  if (hits.length > 0) fail(`engine core imports banned modules:\n${hits.join('\n')}`)
  console.log('engine-core-clean: ok（引擎内核 import 无 runtime 日志 / shared paths / 裸根 shared，shared 只走子路径）')
}

/** P7 cli-package-import：CLI 只经包名消费能力层；能力层纯度；扩展源码零 runtime 引用。 */
function scanCliPackageImport() {
  // ① 守望 CLI 入口源码 import 能力层包
  const cliFiles = walk(join(EXT_SRC, 'quota-watch', 'cli')).filter((f) => f.endsWith('.ts'))
  if (cliFiles.length === 0) fail('quota-watch/cli 目录不存在或无 TS 源码')
  const cliImportsPackage = readAll(cliFiles).some(({ text }) =>
    /from\s+['"]@taiji\/quota-fetchers(\/|['"])/.test(text))
  if (!cliImportsPackage) fail('守望 CLI 源码未 import 能力层包 @taiji/quota-fetchers')
  // ② CLI 源码零条跨出扩展包目录的相对 import
  const escapes = []
  for (const { file, text } of readAll(cliFiles)) {
    const code = text.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n')
    for (const m of code.matchAll(/from\s+['"](\.\.?\/[^'"]+)['"]/g)) {
      const target = resolve(dirname(file), m[1])
      if (!target.startsWith(EXT_PKG_ROOT)) escapes.push(`${file}: ${m[1]}`)
    }
  }
  if (escapes.length > 0) fail(`守望 CLI 相对 import 跨出扩展包目录:\n${escapes.join('\n')}`)
  // ③ 扩展源码零处引用 runtime 的 quota-providers 路径（能力下沉后消费面只剩能力层包）
  const runtimeRefs = []
  for (const { file, text } of readAll(extensionSourceFiles().concat(cliFiles))) {
    const code = text.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n')
    if (/from\s+['"]@taiji\/runtime/.test(code) || /runtime\/src\/services\/quota-providers/.test(code)) {
      runtimeRefs.push(file)
    }
  }
  if (runtimeRefs.length > 0) fail(`扩展源码仍引用 runtime 引擎路径（应改走 @taiji/quota-fetchers）:\n${runtimeRefs.join('\n')}`)
  // ④ 能力层包源码零 node:fs（G7：凭据只经入参，包内零读凭据文件代码；overlay 读取留消费方）
  const pkgFiles = walk(ENGINE_DIR).filter((f) => f.endsWith('.ts'))
  const fsHits = readAll(pkgFiles)
    .filter(({ text }) => /from\s+['"]node:fs['"]|require\(['"]node:fs['"]\)|from\s+['"]fs['"]/.test(text))
    .map(({ file }) => file)
  if (fsHits.length > 0) fail(`能力层包源码出现 node:fs import（破坏纯函数与凭据入参契约）:\n${fsHits.join('\n')}`)
  console.log('cli-package-import: ok（CLI 经包名 import 能力层且零跨包相对 import；扩展源码零 runtime 引擎路径；能力层零 node:fs）')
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
  const writesToTmp = readAll([...probeFiles, ...libFiles]).every(({ text }) =>
    !text.includes('writeFileSync') || text.includes('mkdtempSync') || text.includes('tmpdir') || text.includes('.taiji-dev'))
  if (!writesToTmp) fail('probe writes outside mkdtemp dirs')
  const vitestConfig = readFileSync(join(REPO_ROOT, 'extensions/universal/provider/vitest.config.ts'), 'utf8')
  if (!vitestConfig.includes('taijiTestConfig')) fail('extension vitest config bypasses taijiTestConfig factory')
  console.log('data-dir-guard: ok（探针 mkdtemp 自建自删；vitest 经 taijiTestConfig 工厂）')
}

/** P6 no-skill-cli-path：G7 并入后扩展与构建配置不得引用 quota-wait 技能目录。 */
function scanNoSkillCliPath() {
  // 范围 = 扩展 src 全量（含 quota-watch/cli——CLI 已收编进包，同样不得残留技能目录
  // 依赖；no-timers 对 CLI 的豁免只针对定时器形态）+ e2e 探针 + 构建脚本。
  // （assets 目录遍历随基线副本退役删除——watch-registry 枝，基线单源在能力层包内。）
  const files = [
    ...readAll(walk(EXT_SRC).filter((f) => f.endsWith('.ts'))),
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

/** P8 watch-registry-read-only（card-08-2 缺口二；rr2-9 接线、rr2-10 扩全）：守望侧
 * 源码的写族 fs 调用面核查。overlay 唯一写方 = runtime 拉取器（data-source-registry
 * 登记 + design.md 保护行），守望侧任何文件偷写 overlay 都是回归信号。
 *
 * 扫描语义（如实登记，防假绿）：
 * - 扫描名册 = 同步写族 + fs.promises 写族 + 流式写 + 哑导别名：按标识符匹配，别名
 *   形态（`import { writeFileSync as w }` / `const { writeFile } = require('fs')` /
 *   `fs.promises.writeFile`）在 import/调用处都保留原词，同被命中。
 * - 断言面 = quota-watch/ 全部 .ts（含 cli/）。其中两个「写面契约文件」按各自名单
 *   白名单：watch-store.ts（watch.json / arm.lock / watch.log 的唯一写方）与
 *   cli/cli-main.ts（result.json / 状态目录的唯一写方）——名单外的写族出现即红，
 *   新增写面必须显式更新名单。
 * - 已知残余（不在本扫描断言面，另行覆盖）：白名单两文件自身仍可能对 overlay 路径
 *   偷写（写族 API 与 overlay 路径的关联静态不可判），内容变化由集成测试层「守望
 *   CLI overlay 写盘纯度」用例（quota-watch-fs.test.ts，sha256 前后不变）兜住；同
 *   字节回写的截断窗口登记在 design.md 保护行。arm 所在扩展进程对 overlay 的写点
 *   同样不在静态可判面。 */
const WATCH_WRITE_FAMILY = /\b(writeFileSync|writeSync|ftruncateSync|fdatasyncSync|fsyncSync|createWriteStream|renameSync|unlinkSync|rmSync|rmdirSync|mkdirSync|appendFileSync|chmodSync|lchmodSync|chownSync|lchownSync|utimesSync|lutimesSync|cpSync|mkdtempSync|mkdtemp|linkSync|symlinkSync|truncateSync|copyFileSync|copyFile|writeFile|appendFile|truncate)\b/g
const WATCH_WRITE_CONTRACT_FILES = {
  'watch-store.ts': ['mkdirSync', 'chmodSync', 'writeFileSync', 'renameSync', 'linkSync', 'unlinkSync'],
  'cli/cli-main.ts': ['mkdirSync', 'writeFileSync', 'renameSync', 'unlinkSync'],
}

function scanWatchRegistryReadOnly() {
  const watchDir = join(EXT_SRC, 'quota-watch')
  // 排除测试目录（W6 起 quota-watch/__tests__ 随子目录就近放置，测试的 mkdtemp/写盘夹具不是生产写面）
  const files = walk(watchDir).filter((f) => f.endsWith('.ts') && !f.includes('__tests__'))
  if (files.length === 0) fail('quota-watch 目录不存在或无 TS 源码')
  const hits = []
  for (const { file, text } of readAll(files)) {
    const rel = file.slice(watchDir.length + 1)
    const code = text.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n')
    const found = [...new Set(code.match(WATCH_WRITE_FAMILY) ?? [])]
    if (found.length === 0) continue
    const contract = WATCH_WRITE_CONTRACT_FILES[rel]
    if (contract === undefined) {
      hits.push(`${rel}: ${found.join(', ')}`)
      continue
    }
    const outsideContract = found.filter((name) => !contract.includes(name))
    if (outsideContract.length > 0) hits.push(`${rel}: 名单外写族 ${outsideContract.join(', ')}（写面契约名单 = ${contract.join(', ')}）`)
  }
  if (hits.length > 0) fail(`守望侧源码出现写族 fs 调用（overlay 唯一写方 = runtime 拉取器；写面契约文件见 static-scan 名单注释）:\n${hits.join('\n')}`)
  console.log('watch-registry-read-only: ok（守望侧源码零名单外写族 fs 调用；overlay 写侧单源保持 runtime）')
}

const check = process.argv[2]
const checks = { 'no-timers': scanNoTimers, 'engine-core-imports': scanEngineCoreImports, 'cli-package-import': scanCliPackageImport, 'data-dir-guard': scanDataDirGuard, 'no-skill-cli-path': scanNoSkillCliPath, 'watch-registry-read-only': scanWatchRegistryReadOnly }
if (check === undefined || checks[check] === undefined) {
  console.error(`usage: static-scan.mjs <${Object.keys(checks).join(' | ')}>`)
  process.exit(1)
}
checks[check]()
