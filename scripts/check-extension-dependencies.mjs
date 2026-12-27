#!/usr/bin/env node
/**
 * check-extension-dependencies.mjs —— extension-dependencies.json 一致性检查（S-7）。
 *
 * 背景：R1 MF-6 事故是 extension-dependencies.json 与磁盘上的扩展包清单漂移
 * （已删除的 pi-statusline 残留条目 + schema 无人消费）。本脚本让该文件与磁盘事实
 * 双向对应，漂移立即报错。由 preflight-check.sh 调用（CI: build.yml --ci 拦截）。
 *
 * 检查项：
 * 1. 正向：每个条目 name + directory 必须对应真实 extensions/<dir>/package.json
 *    （name 字段与 package.json.name 精确一致，防改名/误删/错目录）
 * 2. 反向：extensions/{taiji,universal}/ 下每个 @zhushanwen/pi-* 包
 *    必须出现在文件中，directory 与磁盘目录一致
 * 2b. 去重：同一条目 dependsOn 内同一 package 只允许登记一次（一条依赖边 =
 *    一条登记，多个 import 位点合并进同一条 reason）——下游检查全部经 Set
 *    消费 dependsOn，不去重检测则重复条目被静默放行（见 2b）
 * 3. 引用（三向）：①解析——dependsOn.package 为 workspace 内包（@zhushanwen/pi-* /
 *    @taiji/*）时必须可解析（条目、extensions/shared/ 下包、或 packages/ 下包），
 *    防悬空引用；②登记——包 package.json dependencies/peerDependencies 声明的
 *    @zhushanwen/* / @taiji/* 包必须登记进该条目 dependsOn，防漏登记
 *    （ADR-0096/C-ext-30 依赖登记方向机器防线）；③仍声明——type=package 的
 *    登记必须仍在该包 package.json 的 dependencies/peerDependencies 中，防依赖
 *    在 package.json 侧删除后登记单向静默留存（见 3c）；④文件存在——reason
 *    点名的 .ts 路径必须磁盘存在，防文件改名/搬移/删除后 reason 静默悬空（见 3d）
 * 3e. features：mandatory-extensions.json 各条目的可选 features[] 结构校验
 *    （validateMandatoryFeatures，scripts/lib/extension-features.mjs 零依赖纯函数）
 * 4. 分组：包必须在 taiji/（taiji 集成）或 universal/（独立通用）分组下；
 *    package.json 的 taiji.role 必须与所在分组一致；role=taiji 的包必须在
 *    mandatory-extensions.json（taiji 集成包随应用打包，见 docs/extensions/extension-conventions.md）
 *
 * 零第三方依赖（node:fs/node:path）。退出码：0 = 通过；1 = 违规。
 */
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs'
import { dirname, join, extname, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { validateMandatoryFeatures } from './lib/extension-features.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = join(__dirname, '..')
const EXT_DIR = join(ROOT, 'extensions')
const SHARED_DIR = join(EXT_DIR, 'shared')
const GROUPS = ['taiji', 'universal']
const DEPS_FILE = join(ROOT, 'extension-dependencies.json')
const MANDATORY_FILE = join(ROOT, 'packages/shared/src/mandatory-extensions.json')

let failed = 0
const fail = (msg) => {
  console.error(`  ✗ ${msg}`)
  failed = 1
}

/** 读 base 下一层各子目录的 package.json（无该文件的子目录跳过），返回 [{ dir, name, pkg }] */
function scanPackageDirs(baseDir) {
  const found = []
  if (!existsSync(baseDir)) return found
  for (const dir of readdirSync(baseDir)) {
    const pkgFile = join(baseDir, dir, 'package.json')
    if (!existsSync(pkgFile)) continue
    const pkg = JSON.parse(readFileSync(pkgFile, 'utf-8'))
    found.push({ dir, name: pkg.name, pkg })
  }
  return found
}

const isPiPackage = (name) => name?.startsWith('@zhushanwen/pi-')

const deps = JSON.parse(readFileSync(DEPS_FILE, 'utf-8'))
const entries = deps.extensions ?? []

// ── 1. 正向：条目 → 磁盘 package.json ───────────────────────────────
for (const entry of entries) {
  if (!entry.directory.startsWith('extensions/')) {
    fail(`条目 ${entry.name} 的 directory 必须以 extensions/ 开头: ${entry.directory}`)
    continue
  }
  const pkgFile = join(ROOT, entry.directory, 'package.json')
  if (!existsSync(pkgFile)) {
    fail(`条目 ${entry.name} 指向不存在的包目录: ${entry.directory}（包已删除/移动？）`)
    continue
  }
  const pkg = JSON.parse(readFileSync(pkgFile, 'utf-8'))
  if (pkg.name !== entry.name) {
    fail(`条目 ${entry.name} 与 ${entry.directory}/package.json 的 name 不一致: ${pkg.name}`)
  }
}

// ── 2. 反向：分组目录下 pi-* 包必须在文件中 ────────────────────────
const diskPackages = []
for (const group of GROUPS) {
  for (const { dir, name, pkg } of scanPackageDirs(join(EXT_DIR, group))) {
    if (!isPiPackage(name)) continue
    diskPackages.push({ name, directory: `extensions/${group}/${dir}`, group, dir, pkg })
  }
}
// extensions/ 一层不允许散装 pi-* 包（分组后残留 = 路径适配漏改）；
// 分组目录与 shared/ 一层无 package.json，scanPackageDirs 天然跳过
for (const { dir, name } of scanPackageDirs(EXT_DIR)) {
  if (isPiPackage(name)) {
    fail(`包 ${name} 位于 extensions/ 一层（${dir}/），必须移入 taiji/ 或 universal/ 分组`)
  }
}
for (const pkg of diskPackages) {
  const entry = entries.find((e) => e.name === pkg.name)
  if (!entry) {
    fail(`磁盘存在但文件缺失条目: ${pkg.name}（extension-dependencies.json 漏记）`)
  } else if (entry.directory !== pkg.directory) {
    fail(`条目 ${pkg.name} 的 directory 与磁盘不一致: 文件=${entry.directory} 磁盘=${pkg.directory}`)
  }
}

// ── 2b. dependsOn 同包重复条目：一条依赖边只允许登记一次 ────────────
// 后续检查（3 引用解析、3b 登记闭环、3c 仍声明）全部经 Set 或声明清单消费
// dependsOn——同一条目内同一 package 重复登记两条时，Set 去重让全部下游
// 检查静默放行，重复条目无人拦截地留存。一条依赖边 = 一条登记：同一依赖的
// 多个 import 位点合并进同一条 reason（见 docs/extensions/extension-conventions.md
// 「Extension 依赖管理」），重复即红。
for (const entry of entries) {
  const seen = new Set()
  for (const dep of entry.dependsOn ?? []) {
    if (seen.has(dep.package)) {
      fail(`条目 ${entry.name} 的 dependsOn 重复登记 ${dep.package}（一条依赖边只登记一次，多个 import 位点合并进同一条 reason，见 docs/extensions/extension-conventions.md「Extension 依赖管理」）`)
    }
    seen.add(dep.package)
  }
}

// ── 3. 引用：dependsOn 的 workspace 内包必须可解析 ──────────────────
const entryNames = new Set(entries.map((e) => e.name))
const sharedNames = new Set(scanPackageDirs(SHARED_DIR).map((p) => p.name))
const packageNames = new Set(scanPackageDirs(join(ROOT, 'packages')).map((p) => p.name))
for (const entry of entries) {
  for (const dep of entry.dependsOn ?? []) {
    const name = dep.package
    if (name.startsWith('@zhushanwen/') || name.startsWith('@taiji/')) {
      if (!entryNames.has(name) && !sharedNames.has(name) && !packageNames.has(name)) {
        fail(`条目 ${entry.name} 的 dependsOn 引用无法解析: ${name}`)
      }
    }
  }
}

// ── 3b. 反向：package.json 声明的内部依赖必须登记进 dependsOn ──────
// 正向（检查项 3）只防「登记了不存在的包」，防不了「真实依赖不登记」——依赖
// 漏登记会让 ADR-0096/C-ext-30 的「依赖登记方向」只剩 review 兜底（extensions
// 未经登记即可消费共享包/他包，绕过登记审计面）。反向闭环 = dependencies/
// peerDependencies 声明的 @zhushanwen/* / @taiji/* 包必须出现在该条目
// dependsOn，漏登记即红（type 不限：package/optional/runtime 均为合法登记形态）。
const internalDep = (name) => name?.startsWith('@zhushanwen/') || name?.startsWith('@taiji/')
const reverseCheckTargets = [
  ...diskPackages,
  ...scanPackageDirs(SHARED_DIR).map((p) => ({ ...p, directory: `extensions/shared/${p.dir}` })),
]
for (const pkg of reverseCheckTargets) {
  if (!internalDep(pkg.name)) continue
  const entry = entries.find((e) => e.name === pkg.name)
  if (!entry) {
    // 分组包缺条目已由检查项 2 报过，不重复计数；shared 库缺条目此前无检查
    // 覆盖（检查项 2 只扫分组目录）——包存在却无条目 = 依赖图节点缺失，
    // 其 dependsOn 无处登记，在此一并拦截
    if (pkg.directory.startsWith('extensions/shared/')) {
      fail(`shared 库 ${pkg.name}（${pkg.directory}）无 extension-dependencies.json 条目（依赖图节点缺失，无法登记其 dependsOn）`)
    }
    continue
  }
  const registered = new Set((entry.dependsOn ?? []).map((d) => d.package))
  const declared = [
    ...Object.keys(pkg.pkg.dependencies ?? {}),
    ...Object.keys(pkg.pkg.peerDependencies ?? {}),
  ].filter(internalDep)
  for (const dep of declared) {
    if (!registered.has(dep)) {
      fail(`包 ${pkg.name} 的 package.json 依赖 ${dep} 未登记进该条目 dependsOn（依赖漏登记，见 docs/extensions/extension-conventions.md「Extension 依赖管理」）`)
    }
  }
}

// ── 3c. 反向：登记 → 仍声明（type=package 的 dependsOn 必须仍在 package.json 声明）──
// 3b 只防「声明了不登记」，防不了「登记了但 package.json 已不再声明」——依赖在
// package.json 侧删除后（重构收敛、依赖搬迁），登记条目无人拦截地静默留存，
// extension-dependencies.json 与磁盘事实单向漂移（scheduler 的
// 旧实例：某共享库的 import 与 package.json dependencies 同删，登记及其 reason
// 仍指原状）。故对 type=package 的登记补
// 「仍声明」校验，与 3b 合成声明 ↔ 登记的双向闭环。
//
// 只覆盖 type=package：runtime 型登记本就「代码层零 import、不体现于
// package.json」，optional 型允许纯运行时协作（ask-user ↔ subagent-workflow 的
// globalThis 握手、goal → todo 的 prompt 软建议）——两者不声明即合法形态，纳入
// 本检查会误报（见 docs/extensions/extension-conventions.md「Extension 依赖管理」
// 类型表的「在 package.json 中体现」列）。
for (const entry of entries) {
  const pkgFile = join(ROOT, entry.directory, 'package.json')
  if (!existsSync(pkgFile)) continue // 条目 → 磁盘的不一致已由检查项 1 报过
  const pkg = JSON.parse(readFileSync(pkgFile, 'utf-8'))
  const declared = new Set([
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.peerDependencies ?? {}),
  ])
  for (const dep of entry.dependsOn ?? []) {
    if (dep.type !== 'package') continue
    if (!declared.has(dep.package)) {
      fail(`条目 ${entry.name} 登记（type=package）的 ${dep.package} 已不在 ${entry.directory}/package.json 的 dependencies/peerDependencies 中声明（登记残留：package.json 侧依赖已删除，登记需同步删除，见 docs/extensions/extension-conventions.md「Extension 依赖管理」）`)
    }
  }
}

// ── 3d. 反向：reason → 文件存在（dependsOn.reason 点名的路径必须磁盘存在）──
// 3c 只覆盖「登记 → package.json 仍声明」的包级存在性，管不到 reason 文本。
// reason 是依赖边的语义说明，惯常点名 import 文件（src/xxx.ts）；文件被改名 /
// 搬目录 / 删除后（目录分组、模块下沉 core、ADR-0112 砍防御机制），reason 里的
// 路径静默悬空——读者按图索骥找到不存在文件，登记反而误导。此类漂移曾遍布 20 处
// （subagent-workflow / plan / goal / base-tool-enhance 等条目），且无任何检查能
// 发现。故对 reason 点名的 .ts 路径补「必须磁盘存在」校验，与 3c 同批把
// 「登记 ↔ 磁盘」闭到文件级。
//
// 解析三态（按 token 前缀分流，写 reason 时按此选形）：
//   src/xxx.ts                → <entry.directory>/src/xxx.ts（本包源文件）
//   packages/…、extensions/…  → 仓库根相对（跨包点名他包内部文件时显式写全，
//                               如 pending emit 端在 subagent-core 的哪些文件）
//   dir/xxx.ts（无 src/ 前缀）→ <entry.directory>/src/dir/xxx.ts（分组前遗留的
//                               简写形态，与 src/ 前缀同解，一并覆盖）
// 两种简写按单文件展开：斜杠串列的裸文件名清单（a.ts/b.ts/c.ts）逐项拆分；
// 花括号枚举（src/core/{a,b}.ts）逐项展开。
//
// 只检查含 `/` 的路径形 token：裸文件名（tool.ts、index.ts）与行文用词不可分辨
// （「对齐 tool.ts 的形态」里的 tool.ts 未必指本包文件），纳入会把合法说明误报
// 成悬空引用。裸文件名不是机器可判定的引用，故不在本检查射程内。
const REASON_PATH_RE = /(?:src\/)?[\w./{}-]+\.ts/g

/** 花括号枚举展开：`a/{b,c}.ts` → [`a/b.ts`, `a/c.ts`]（无花括号原样返回） */
function expandBraces(token) {
  const m = /\{([^{}]*)\}/.exec(token)
  if (!m) return [token]
  const out = []
  for (const alt of m[1].split(',')) {
    out.push(...expandBraces(token.replace(m[0], alt.trim())))
  }
  return out
}

/** reason 文本 → 待校验的路径单元清单（含花括号展开与斜杠串列拆分） */
function reasonPathUnits(reason) {
  const units = []
  REASON_PATH_RE.lastIndex = 0
  let m
  while ((m = REASON_PATH_RE.exec(reason))) {
    if (!m[0].includes('/')) continue // 裸文件名不可判别，见上方射程说明
    for (const expanded of expandBraces(m[0])) {
      const parts = expanded.split('/')
      // 斜杠串列的裸文件名清单（每段都以 .ts 结尾）→ 逐段当独立文件名解析
      if (parts.length > 1 && parts.every((p) => p.endsWith('.ts'))) {
        units.push(...parts)
      } else {
        units.push(expanded)
      }
    }
  }
  return units
}

/** 路径单元 → 磁盘绝对路径候选（按前缀三态分流；取第一个存在的） */
function reasonPathCandidates(entryDir, unit) {
  if (unit.startsWith('src/')) return [join(ROOT, entryDir, unit)]
  if (unit.startsWith('packages/') || unit.startsWith('extensions/')) {
    return [join(ROOT, unit)]
  }
  return [join(ROOT, entryDir, 'src', unit)]
}

for (const entry of entries) {
  for (const dep of entry.dependsOn ?? []) {
    for (const unit of reasonPathUnits(dep.reason ?? '')) {
      const hit = reasonPathCandidates(entry.directory, unit).some(
        (p) => existsSync(p) && statSync(p).isFile(),
      )
      if (!hit) {
        fail(`条目 ${entry.name} 的 dependsOn reason 点名路径不存在: ${unit}（登记目录 ${entry.directory}；文件已改名/搬移/删除？同步修正 reason，或补 src/、packages/、extensions/ 前缀写全路径）`)
      }
    }
  }
}

// ── 3e. mandatory-extensions.json 的 features 声明结构校验 ──────
// 子开关声明（可选 features[]）的唯一权威 = mandatory-extensions.json；结构非法在
// pre-commit（本脚本）与 runtime 启动（validateExtensionFeatureDeclarations）双落点拦截。
const mandatoryEntries = JSON.parse(readFileSync(MANDATORY_FILE, 'utf-8'))
for (const problem of validateMandatoryFeatures(mandatoryEntries)) {
  fail(`mandatory-extensions.json features 声明非法: ${problem}`)
}

// ── 4. 分组：目录位置 ↔ taiji.role ↔ mandatory 清单 ───────────
const mandatoryNames = new Set(mandatoryEntries.map((e) => e.name))
for (const pkg of diskPackages) {
  const role = pkg.pkg['taiji']?.role
  if (role !== pkg.group) {
    fail(`包 ${pkg.name} 的 taiji.role=${role ?? '(缺失)'} 与所在分组目录 ${pkg.group}/ 不一致`)
  }
  if (pkg.group === 'taiji' && !mandatoryNames.has(pkg.name)) {
    fail(`包 ${pkg.name} 在 taiji/ 分组（taiji 集成）但不在 mandatory-extensions.json，builtin 集合与职责分组矛盾`)
  }
}

// ── 5. 一层路径残留：活文件禁止引用 extensions/<pkg>/（分组后必须带 taiji|universal 前缀）──
// 背景：2026-08-22 目录分组时人工适配了 14 处写死一层路径的引用（脚本/eslint/tsconfig/
// 文档），本检测防新引用回退。包名清单从磁盘动态构建（新增包自动纳入检测范围）。
// 检测范围 = 活代码/配置/活文档；历史记录与构建产物不检测（保留当时事实，不追溯改写）：
//   - resources/：staged 构建产物（bundle 时已是新路径，磁盘残留旧 staged 无意义）
//   - CHANGELOG.md / adr/ / 包内 docs/：历史记录（当时路径是事实）
//   - (?<!\./)：排除包内相对导入 ./extensions/<pkg>（与仓库顶层 extensions/ 无关）
//   - (?<!agent/)：排除 pi 全局安装目录 ~/.pi/agent/extensions/<pkg>（平铺布局，
//     与仓库分组路径无关；README 安装命令的合法目标）
//   - (?<!packages/extensions/)：排除外部 monorepo 的 packages/extensions/ 布局
//     （如 oh-pi 调研引用，非本仓路径）
//   - (?<!\w)：排除 abcextensions/xxx 之类的子串前缀误匹配
//   - (?<!docs/)：排除 docs/extensions/<name>/... 文档目录路径（topic 目录与包名
//     同名时——如 smart-context 设计文档目录——不是包路径引用）
//   - (?<!src/)：排除包内 `src/extensions/<pkg>/` 模块命名空间——extension-protocol 的
//     plan 契约模块 `src/extensions/plan/` 与仓库根旧单层路径 extensions/<pkg>/ 撞名。
//     [HISTORICAL] 2026-09-24 plan 状态机契约落地时，本检查（一层路径残留）把指向契约
//     模块的简写注释（形如 `extensions/<pkg>/review-contract.ts` 的简写指向 src/extensions/plan/
//     模块，6 文件 8 处）误报为旧一层路径残留、拦下 U2 提交——根因 = 简写未含 `src/`
//     落进匹配域；处置 = 误报后简写已改无歧义全限定形（含 `src/`），并加本豁免防模块
//     命名空间再次被误判。真正的一层路径残留（extensions/<pkg>/ 前无 src/）仍按原样拦截，
//     检测范围不减。（本注释自身用 <pkg> 占位描述匹配形，避免自命中——同上方各条先例。）
//   - (?![\w-]) 终止黑名单：包名边界 = 后面不是字母数字/连字符。不用白名单枚举
//     （[/\s"'\`,)\]]|$）——白名单漏全角标点/英文句点，中文文档全角括号包路径的
//     高频写法会逃逸（2026-08-22 审查实证，扩大后即抓出 6 处漏网）
const SCAN_ROOTS = ['scripts', 'packages', 'apps', 'extensions', 'docs/extensions', '.agents/skills']
const SKIP_DIRS = new Set(['node_modules', 'dist', 'coverage', '__pycache__', 'resources'])
const SKIP_PATH_PARTS = ['/adr/']
const SCAN_EXT = new Set(['.ts', '.mjs', '.js', '.cjs', '.sh', '.py', '.yml', '.yaml', '.json', '.md'])

// 动态包名清单：分组包 + shared 库（一层引用 shared 库同样非法）
const knownNames = new Set(diskPackages.map((p) => p.dir))
for (const dir of readdirSync(SHARED_DIR)) {
  if (existsSync(join(SHARED_DIR, dir, 'package.json'))) knownNames.add(dir)
}

const staleRe = new RegExp(`(?<!\\w)(?<!\\./)(?<!agent/)(?<!packages/extensions/)(?<!docs/)(?<!src/)extensions/(${[...knownNames].join('|')})(?![\\w-])`)
// 历史记录判定：CHANGELOG / ADR / 验收报告 / 包内 docs 设计记录 / 历史事故文档
// （包内 docs 的分组名用 GROUPS 构建，新增分组单点同步）
const groupDocsRe = new RegExp(`^extensions/(${GROUPS.join('|')})/[^/]+/docs/`)
const HISTORICAL_FILES = new Set([
  'docs/extensions/tool-schema-openai-compat.md', // 2026-07 OpenAI 兼容事故复盘，路径为当时事实
])
function entryIsHistorical(rel) {
  const norm = `/${rel}`
  if (HISTORICAL_FILES.has(rel)) return true
  if (rel === 'CHANGELOG.md' || rel.endsWith('/CHANGELOG.md')) return true
  if (SKIP_PATH_PARTS.some((part) => norm.includes(part))) return true
  if (groupDocsRe.test(rel)) return true
  return false
}
function* scanFiles(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue
    const p = join(dir, entry.name)
    if (entry.isDirectory()) {
      yield* scanFiles(p)
    } else {
      if (SCAN_EXT.has(extname(entry.name))) yield p
    }
  }
}
let staleScanned = 0
for (const root of SCAN_ROOTS) {
  if (!existsSync(join(ROOT, root))) continue
  for (const file of scanFiles(join(ROOT, root))) {
    // Windows 兼容：readdirSync 产出 OS 分隔符（win 为 \），而下方历史豁免判断
    // （endsWith('/CHANGELOG.md') / SKIP_PATH_PARTS / groupDocsRe）全按 POSIX 正斜杠书写——
    // 不归一化则 Windows CI 上豁免全部失配，CHANGELOG/验收报告等历史文件被误报一层路径残留
    // （2026-08-23 main CI Build win 挂掉的根因）。统一归一化为正斜杠再判断。
    const rel = file.slice(ROOT.length + 1).split(sep).join('/')
    if (entryIsHistorical(rel)) continue
    staleScanned++
    const text = readFileSync(file, 'utf-8')
    const m = staleRe.exec(text)
    if (m) {
      const line = text.slice(0, m.index).split('\n').length
      fail(`一层路径残留: ${rel}:${line} 引用 "${m[0]}"（分组后应为 extensions/{taiji|universal}/${m[1]}/）`)
    }
  }
}

if (failed === 0) {
  console.log(`✓ extension-dependencies.json 一致（${entries.length} entries ↔ 磁盘 ${diskPackages.length} 包，分组/role/路径残留 ${staleScanned} 文件扫描通过）`)
  process.exit(0)
}
console.error('extension-dependencies.json 与磁盘不一致，修复后重跑（见上方 ✗ 明细）')
process.exit(1)
