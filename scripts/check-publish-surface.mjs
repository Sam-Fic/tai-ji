#!/usr/bin/env node
/**
 * check-publish-surface.mjs —— packages/ 方向 npm 发布范围一致性检查
 * （约束 C-proc-11，设计 docs/architecture/npm-publish-surface-guard.md）。
 *
 * 背景：npm 对 files 白名单里磁盘上不存在的条目静默跳过——白名单承诺与构建产出
 * 之间零反馈。subagent-core 0.4.0/0.5.1 tarball 缺 dist.bundle（files 声明了该档，
 * 但发布流程不构建它）即此缺口的事故形态。
 *
 * 动态发现：扫 packages/ 下 private !== true 且 files 含 dist 前缀目录条目的包
 * （当前 7 包：@zhushanwen/extension-protocol / @zhushanwen/session-delivery /
 * @zhushanwen/subagent-core / @zhushanwen/subagent-engine-sdk /
 * @zhushanwen/pi-subagent-cli / @zhushanwen/zcode-subagent-cli /
 * @zhushanwen/pi-rpc；未来新增 dist 发布包自动纳入检查范围）。
 *
 * 检查项（设计 D5，双向封住「files ↔ 产物」两个漂移方向）：
 * 1. 幽灵条目（幽灵声明方向）：files 每个条目磁盘存在且非空——判定信号以磁盘
 *    stat 为准而非字符串尾斜杠（磁盘是目录 → 须至少含 1 文件；是文件 → 须存在
 *    且非零字节；glob 条目 → 须至少命中 1 文件）。npm 排除语义条目（`!` 前缀）
 *    是「从 tarball 扣掉」的规则、非存在性承诺，不参与幽灵检查与体积估算。
 * 2. 自包含探针（存在 dist.bundle 命名约定目录的包）：静态扫描
 *    dist.bundle/index.cjs 的全部 require 说明符，三步判定顺序固定为（设计 D3，
 *    顺序即防呆——fs/promises 内建子路径必须先于含 / 分流被 PASS）：
 *    ① isBuiltin（覆盖裸名 / node: 前缀 / 内建子路径三形态）
 *    ② 相对路径（./ ../ 开头）
 *    ③ 裸包名形态红（指向 tsup noExternal）；子路径形态须命中豁免清单（fail-closed）
 * 3. 产物目录反向覆盖（漏声明方向）：包目录下磁盘存在的顶层 dist* 目录必须被
 *    files 至少一个条目覆盖（目录条目或同名精确条目，允许无尾斜杠形态）。
 * 4. workspace 依赖发布闭包（依赖可解析性，2026-09 pi-subagent-cli → pi-rpc
 *    首发缺口）：dependencies / peerDependencies 指向 workspace 内包的依赖 X，
 *    「registry 可解析」静态信号 = X 登记在 PUBLISHED_REGISTRY_PACKAGES（首次
 *    publish 后人工登记）∨ X 有 pending changeset（本次发布会发布）。两信号
 *    皆无 → 红：publish 替换 workspace:* 为 ^<version> 后 registry E404，
 *    依赖方 tarball 装不上（npm install 阶段，晚于检查项 1-3）。
 *    零网络 fail-closed；外部依赖（ajv 等）registry 存在性零网络不可验，不纳入。
 * 5. exports 键集 ⊆ publishConfig.exports 键集（workflow-redesign 收尾批新增）：
 *    npm publish 时 publishConfig.exports 整体替换顶层 exports——替换面缺键的
 *    子入口在 npm 安装态 ERR_PACKAGE_PATH_NOT_EXPORTED（subagent-core ./workflow
 *    等子入口形态）；通配键按 Node exports 模式语义兼容。
 * 6. publishConfig 指针目标文件在磁盘存在（fail-closed）：publishConfig 的
 *    main / module / types / exports 指针是 npm 安装态的入口（顶层指针指向 src
 *    供 workspace 形态），npm publish 不构建、照原样打包——指针指向实际不存在的
 *    产物（如 .mjs/.d.mts 而 tsup 产出 .js/.d.ts）时发布即断链，消费方 import
 *    ERR_MODULE_NOT_FOUND。指针相对包目录解析须命中磁盘上的非空文件；exports
 *    通配目标按通配前的静态前缀目录判定（须存在且含 ≥1 文件）。
 *
 * 体积估算 warning（不红，设计 D7 机器回显）：files 条目磁盘求和超 5MB 输出
 * warning，提示触发 D7 重审——重审触发不靠发布者人眼看 npm pack 输出。
 *
 * 运行时机：dist 类包构建之后（干净 checkout 上产物缺失即红——刻意不挂
 * pre-commit，设计 D2：dist 产物被 gitignore，与 extensions 方向不对称）。
 * 调用：`node scripts/check-publish-surface.mjs`（任意 cwd，路径自 import.meta.url
 * 推导）。全绿 exit 0（可有 notice/warning）；任一红 exit 1。零第三方依赖。
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { dirname, join, relative, resolve as resolvePath } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = join(__dirname, '..')

// 纯函数 + rootDir 注入导出清单（scripts/__tests__/check-publish-surface.test.mjs
// 用 tmpdir fixture 驱动，不依赖真实仓库状态）。仅 CLI 直跑时执行下方 main()。
export {
  discoverGuardedPackages,
  checkGhostEntries,
  checkSelfContained,
  checkReverseCoverage,
  checkDependencyClosure,
  checkExportsKeyCoverage,
  checkPublishConfigTargets,
  exportsKeyCovers,
  estimateFilesSize,
  runGuard,
}

/** 体积 warning 阈值（设计 D7：单版 tarball 总体积 > 5MB 触发重审） */
const SIZE_WARN_BYTES = 5 * 1024 * 1024

/**
 * 已发布到 npm registry 的 workspace 包清单（「registry 可解析」静态信号，检查项 4）。
 * 历史：该信号曾用 X/CHANGELOG.md 存在性（changeset version 与 publish 同链产物）；
 * 2026-09-15 全仓 CHANGELOG 清除后改用显式清单——零网络、fail-closed 不变。
 * 维护纪律：新包首次 publish 完成后把包名登记进本清单（merge skill 发布阶段核对项）；
 * 清单漏登只产生假红（按指引登记即绿），清单错登（未发布却列入）才是假绿——禁预登。
 * 核对命令（发布窗口用）：for d in extensions/{taiji,universal,shared}/* packages/*; do
 *   npm view $(node -p "require('$d/package.json').name") version; done
 */
const PUBLISHED_REGISTRY_PACKAGES = new Set([
  // extensions/taiji 组：W4 合包后 @zhushanwen/pi-host-bridge 待首次 publish 后按上方
  // 维护纪律登记（禁预登——未发布先登 = 假绿）。
  // extensions/universal 组（已登记 4；pi-plan / pi-scheduler / pi-todo 已随 W3 并入 pi-goal；
  // pi-session-reader / pi-session-manager / pi-rename-session 已随 W5 并入 pi-session；
  // pi-provider-aggregation / pi-provider-live-sync / pi-network-proxy / pi-retry-rules 已随 W6
  // 并入 pi-provider；pi-ask-user 已随 W7 并入 pi-permission；pi-base-tool-enhance /
  // pi-structured-output 已随 W7 并入 pi-base-tools——新包 pi-session / pi-provider /
  // pi-base-tools / pi-notify 待首次 publish 后按维护纪律登记）
  '@zhushanwen/pi-goal',
  '@zhushanwen/pi-permission',
  '@zhushanwen/pi-smart-context',
  '@zhushanwen/pi-subagent-workflow',
  // extensions/shared 组（0）：pi-ext-kit 待首次 publish 后按维护纪律登记
  // packages 组（10）
  // extension-protocol / session-delivery：原 @taiji/* scope（npm 无 taiji org，
  // 2026-09-16 改发 @zhushanwen），随 npm-extension-protocol-first 首发登记
  // session-core / zcode-session-source：随 v0.10.4 npm 批次首发登记
  // state-machine：随 v0.11.10 npm 批次首发登记（extension-protocol / subagent-core 的 dependencies）
  '@zhushanwen/extension-protocol',
  '@zhushanwen/session-core',
  '@zhushanwen/session-delivery',
  '@zhushanwen/pi-rpc',
  '@zhushanwen/pi-subagent-cli',
  '@zhushanwen/state-machine',
  '@zhushanwen/subagent-core',
  '@zhushanwen/subagent-engine-sdk',
  '@zhushanwen/zcode-session-source',
  '@zhushanwen/zcode-subagent-cli',
])

/**
 * 检查项 2 的子路径豁免清单（设计 D3：fail-closed，未命中即红）。
 * 成因：ajv 被 vendor 进 bundle 后，其 codegen 生成验证函数源码时写入的字符串
 * 字面量（scopeValue 的 code 属性）——进程内执行走 ref 注入、不发生真实 require，
 * 运行时自包含成立。产物实测 4 处，形态统一为 require("ajv/dist/runtime/<x>").default。
 * expectedCount 与 formAnchor 是防漏报锚点：命中超预期（同前缀混入真实 require）
 * 或形态失配即红；少于预期输出 notice 提示复核登记（vendor 版本变化的良性漂移）。
 */
const SUBPATH_EXEMPTIONS = [
  { prefix: 'ajv/dist/runtime/', expectedCount: 4, formAnchor: '.default' },
]

/** require 说明符提取（兼容单/双引号；共享 g 正则，重入前须重置 lastIndex） */
const REQUIRE_RE = /require\s*\(\s*["']([^"']+)["']\s*\)/g

// ---------- TS 源直发包的 private 包运行时 import 告警（检查项 4 的姊妹面）----------

/**
 * 扩展组目录名（extensions/ 下的分组层；与 extension-conventions「目录分组」一致）。
 * 本检查的主扫描面（discoverGuardedPackages）只覆盖 packages/ 的 dist 发布包；
 * @zhushanwen/pi-* 扩展走「TS 源直发、无构建」形态，运行时依赖闭包由本函数补位
 * （dmg-r1-1：检查项 4 只查 dependencies/peerDependencies 清单，对「src 顶层 import
 * 私有包」结构性失明——devDependencies 不进 tarball 依赖树）。
 */
const EXTENSION_GROUP_DIRS = ['taiji', 'universal', 'shared']

/** private workspace 包名集合（@taiji/*：packages/ 下 private:true 的包，永不进 tarball 依赖树）。 */
function indexPrivatePackageNames(packagesDir) {
  const names = new Set()
  if (!existsSync(packagesDir)) return names
  for (const e of readdirSync(packagesDir, { withFileTypes: true })) {
    if (!e.isDirectory()) continue
    const pkgFile = join(packagesDir, e.name, 'package.json')
    if (!existsSync(pkgFile)) continue
    const pkg = JSON.parse(readFileSync(pkgFile, 'utf-8'))
    if (pkg.private === true && typeof pkg.name === 'string') names.add(pkg.name)
  }
  return names
}

/**
 * 从 TS 源文本剥掉 type-only 引用语句（import type / export type，编译后消失，
 * 不构成运行时依赖），返回余文。
 */
function stripTypeOnlyImportClauses(text) {
  return text
    .replace(/^import\s+type\s[\s\S]*?from\s*["'][^"']+["'];?$/gm, '')
    .replace(/^export\s+type\s[\s\S]*?from\s*["'][^"']+['"];?$/gm, '')
}

/**
 * TS 源直发包运行时 import private 包检测：扫描包内全部 .ts 文件的
 * import/export-from/动态 import 说明符，命中 private workspace 包名（@taiji/*）
 * 即产出告警行（不红——属发布面缺口登记而非可机判硬错，修复方向随 dmg-r1-1
 * 裁决：能力下沉已发布契约包 / 惰性加载 / 包改 taiji 集成分组）。
 *
 * @param {string} pkgDir 扩展包目录
 * @param {string} pkgName 包名（告警定位用）
 * @param {Set<string>} privateNames indexPrivatePackageNames 结果
 */
function checkTsSourcePrivateImports(pkgDir, pkgName, privateNames) {
  const problems = []
  const srcDir = join(pkgDir, 'src')
  if (!existsSync(srcDir)) return problems
  // 逐包名收集全部命中文件：告警示例优先取生产码文件（__tests__/e2e 命中同为真实
  // 缺口——src/ 整目录进 tarball——但生产码更能定位修复面）。
  const hits = new Map()
  for (const file of listDirFiles(srcDir)) {
    if (!file.endsWith('.ts')) continue
    const text = stripTypeOnlyImportClauses(readFileSync(file, 'utf-8'))
    for (const m of text.matchAll(/from\s*["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)/g)) {
      const spec = m[1] ?? m[2]
      const base = spec.split('/').slice(0, 2).join('/')
      if (!privateNames.has(base)) continue
      if (!hits.has(base)) hits.set(base, [])
      hits.get(base).push(relative(pkgDir, file))
    }
  }
  const exemplarOf = (files) => files.find((f) => !f.includes('__tests__') && !f.includes('/e2e/')) ?? files[0]
  for (const [name, files] of hits) {
    const firstFile = exemplarOf(files)
    problems.push(
      [
        `TS 源直发包 ${pkgName} 的 src/ 运行时 import 了 private workspace 包 "${name}"（首发于 ${firstFile}）`,
        `  ——本包 TS 源直发、无构建产物，devDependencies 不进 tarball 依赖树，npm 安装态模块加载即 Cannot find module`,
        `  修复方向（dmg-r1-1 裁决①）：能力下沉已发布的 @zhushanwen/* 契约包，或改惰性加载降级；若能力本质 taiji 专属则包改 taiji 集成分组`,
      ].join('\n'),
    )
  }
  return problems
}

/**
 * 扩展组 TS 源直发包扫描（runGuard 的姊妹通道）：逐包调 checkTsSourcePrivateImports，
 * 产出告警（warnings，不红）。extensions/ 目录缺失（fixture）静默跳过。
 */
function scanExtensionTsSourcePackages(rootDir, privateNames, warnings) {
  const extRoot = join(rootDir, 'extensions')
  if (!existsSync(extRoot)) return
  for (const group of readdirSync(extRoot, { withFileTypes: true })) {
    if (!group.isDirectory() || !EXTENSION_GROUP_DIRS.includes(group.name)) continue
    for (const pkgDir of readdirSync(join(extRoot, group.name), { withFileTypes: true })) {
      if (!pkgDir.isDirectory()) continue
      const pkgFile = join(extRoot, group.name, pkgDir.name, 'package.json')
      if (!existsSync(pkgFile)) continue
      const pkg = JSON.parse(readFileSync(pkgFile, 'utf-8'))
      if (pkg.private === true || typeof pkg.name !== 'string') continue
      for (const p of checkTsSourcePrivateImports(dirname(pkgFile), pkg.name, privateNames)) {
        warnings.push(`${pkg.name}: ${p}`)
      }
    }
  }
}

// ---------- 磁盘工具 ----------

/** 递归收集目录下全部文件路径（照 check-extension-files.mjs 惯例） */
function listDirFiles(dir) {
  const out = []
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name)
      if (e.isDirectory()) walk(p)
      else out.push(p)
    }
  }
  walk(dir)
  return out
}

/**
 * glob 条目 → 正则（minimatch 语义：globstar（`**` 路径段）可匹配零层目录，
 * 单个 `*` 不跨目录段）。语义与 check-extension-files.mjs 的 inWhitelist 同源，
 * 实现改为分段转换：原脚本的链式 replace 会对前一步已插入的 globstar 正则片段
 * 二次替换其中的 `*`，使无目录前缀的 globstar 形态（如顶层 `**` 加斜杠通配 .js）
 * 退化为只匹配单层前缀——本检查的 files 条目会出现该形态，故按声称语义正确实现
 * （分段转换杜绝二次改写）。
 */
function globToRegExp(glob) {
  const segs = glob.split('/')
  let out = '^'
  for (let i = 0; i < segs.length; i++) {
    const seg = segs[i]
    const isLast = i === segs.length - 1
    if (seg === '**') out += isLast ? '.*' : '(?:[^/]+/)*'
    else {
      out += seg.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')
      if (!isLast) out += '/'
    }
  }
  return new RegExp(`${out}$`)
}

// ---------- 动态发现（设计 D5） ----------

/**
 * 扫 packages/ 下的 dist 发布包：private !== true 且 files 含 dist 前缀目录条目
 * （含 / 的条目取第一段判断前缀——"dist.bundle/" → "dist.bundle"；无 / 的条目
 * 整体判断——"dist"）。files 无 dist 条目的 TS 源直发包（pi-* extension 形态）
 * 不纳入——它们的声明都是 git 内源文件，不存在本缺口。
 */
function discoverGuardedPackages(packagesDir) {
  const found = []
  for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const pkgFile = join(packagesDir, entry.name, 'package.json')
    if (!existsSync(pkgFile)) continue
    const pkg = JSON.parse(readFileSync(pkgFile, 'utf-8'))
    if (pkg.private === true) continue
    const files = Array.isArray(pkg.files) ? pkg.files.filter((f) => typeof f === 'string') : []
    const hasDistEntry = files.some((f) => {
      const first = f.includes('/') ? f.split('/')[0] : f
      return first.startsWith('dist')
    })
    if (hasDistEntry) found.push({ name: pkg.name ?? entry.name, dir: dirname(pkgFile), files })
  }
  return found
}

// ---------- 检查项 1：幽灵条目（幽灵声明方向） ----------

/**
 * files 每个条目磁盘存在且非空。判定信号以磁盘 stat 为准而非字符串尾斜杠：
 * 磁盘是目录 → 递归须至少含 1 文件（npm pack 对空目录同样静默跳过）；是文件 →
 * 须存在且非零字节；含 glob 字符 → 须至少命中 1 文件。
 * 恢复指引按条目形态分流（fixFor）：dist 前缀产物档 → 补构建命令；纯文件条目
 * → 补文件或删条目二选一（非构建产物进不了 workflow 构建段）。
 * 返回 problem 消息数组（多行：定性 + 恢复指引，行首 ✗ 包名前缀由 runGuard 拼）。
 */
function checkGhostEntries(pkgDir, files, pkgName) {
  const problems = []
  // 首段判 dist 前缀与 discoverGuardedPackages 同规则（含 / 取第一段，glob 条目
  // 如 "dist/**/*.cjs" 首段同为 "dist"）；README.md / LICENSE 等纯文件条目指到
  // workflow 构建段会失准——它们不是构建产物。
  const fixFor = (entry) => {
    const first = entry.includes('/') ? entry.split('/')[0] : entry
    return first.startsWith('dist')
      ? `  修复：在 .github/workflows/ 的 release-npm.yml / release-npm-dev.yml / ci.yml\n  三处构建段（ci.yml 段名 Build dist packages）为该档补齐构建命令\n  （pnpm --filter ${pkgName} run <script>）后重推 tag`
      : `  修复：该条目非构建产物——补文件（如 README.md）或从 files 删条目，二选一`
  }
  for (const entry of files) {
    // npm files 官方排除语义（"!path"）：排除规则声明的是「从 tarball 里扣掉」，
    // 不是文件存在性承诺——磁盘上无需存在对应路径，不参与幽灵检查（体积估算
    // 同理跳过：无法从 include 求和里正确扣除被排除的条目，跳过 = 保守高估，warning
    // 方向安全）。
    if (entry.startsWith('!')) continue
    if (entry.includes('*')) {
      const re = globToRegExp(entry)
      const hit = listDirFiles(pkgDir).some((abs) => re.test(relative(pkgDir, abs)))
      if (!hit) {
        problems.push(`files 白名单 glob 条目 "${entry}" 未命中任何文件（幽灵条目）\n${fixFor(entry)}`)
      }
      continue
    }
    const abs = join(pkgDir, entry)
    if (!existsSync(abs)) {
      problems.push(`files 白名单条目 "${entry}" 在磁盘上不存在（幽灵条目）\n${fixFor(entry)}`)
      continue
    }
    const st = statSync(abs)
    if (st.isDirectory()) {
      if (listDirFiles(abs).length === 0) {
        problems.push(`files 白名单条目 "${entry}" 在磁盘上是空目录（幽灵条目——npm pack 对空目录静默跳过）\n${fixFor(entry)}`)
      }
    } else if (st.isFile()) {
      if (st.size === 0) {
        problems.push(`files 白名单条目 "${entry}" 在磁盘上是零字节文件（幽灵条目）\n${fixFor(entry)}`)
      }
    } else {
      problems.push(`files 白名单条目 "${entry}" 磁盘形态异常（非文件非目录——无法验证非空）\n${fixFor(entry)}`)
    }
  }
  return problems
}

// ---------- 检查项 2：自包含探针（设计 D3 三步判定） ----------

/**
 * 静态扫描自包含档入口的全部 require 说明符。三步判定顺序固定为：
 * ① isBuiltin——覆盖裸名（fs）/ node: 前缀（node:fs）/ 内建子路径（fs/promises、
 *    node:fs/promises）三形态，命中即 PASS（不进豁免检查）；
 * ② 相对路径（./ ../ 开头）PASS；
 * ③ 剩余按是否含 / 分流——裸包名形态红（tsup external 残留的真实形态，指向
 *    bundleConfig.noExternal）；子路径形态须命中豁免清单才 PASS，未命中红。
 *
 * @param {string} entryFile 自包含档入口绝对路径（dist.bundle/index.cjs）
 * @param {string} entryRel 报错用相对形态标签
 * @param {string} pkgRel 报错用包目录相对路径（noExternal 修复指引定位 tsup.config.ts）
 */
function checkSelfContained(entryFile, entryRel = 'dist.bundle/index.cjs', pkgRel = 'packages/subagent-core') {
  const problems = []
  const notices = []
  if (!existsSync(entryFile)) {
    problems.push(`自包含档入口 ${entryRel} 不存在——探针无对象（fail-closed）`)
    return { problems, notices }
  }
  const src = readFileSync(entryFile, 'utf-8')
  const exemptions = SUBPATH_EXEMPTIONS.map((e) => ({ ...e, hits: 0, formMismatch: [] }))
  REQUIRE_RE.lastIndex = 0
  let m
  while ((m = REQUIRE_RE.exec(src))) {
    const spec = m[1]
    if (isBuiltin(spec)) continue
    if (spec.startsWith('./') || spec.startsWith('../')) continue
    if (!spec.includes('/')) {
      problems.push(
        [
          `自包含档 ${entryRel} 含外部依赖 require("${spec}")`,
          `  ——自包含档必须内联全部运行时依赖（vendoring 宿主无 node_modules 解析范围）`,
          `  修复：核对 ${pkgRel}/tsup.config.ts bundleConfig.noExternal 后重新构建`,
        ].join('\n'),
      )
      continue
    }
    const ex = exemptions.find((e) => spec.startsWith(e.prefix))
    if (!ex) {
      problems.push(
        [
          `自包含档 ${entryRel} 含子路径外部说明符 require("${spec}")——未命中豁免清单（fail-closed）`,
          `  处置：先分析形态——真实外部残留则修 ${pkgRel}/tsup.config.ts bundleConfig.noExternal；`,
          `  确认为 vendor codegen 字符串字面量（进程内不真实 require）则进 SUBPATH_EXEMPTIONS 并注明成因`,
        ].join('\n'),
      )
      continue
    }
    ex.hits++
    const after = src.slice(m.index + m[0].length)
    if (!/^\s*\.default/.test(after)) ex.formMismatch.push(spec)
  }
  for (const ex of exemptions) {
    if (ex.formMismatch.length > 0) {
      problems.push(
        `豁免条目 "${ex.prefix}*" 形态锚点失配：命中处 require(...) 后未紧跟 "${ex.formAnchor}"（${ex.formMismatch.join(', ')}）——疑似非 codegen 字面量形态，按 fail-closed 复核豁免登记`,
      )
    }
    if (ex.hits > ex.expectedCount) {
      problems.push(
        `豁免条目 "${ex.prefix}*" 命中 ${ex.hits} 处 > 预期计数 ${ex.expectedCount}——同前缀混入真实 require 调用？（前缀过宽被滥用的漏报面，复核豁免登记）`,
      )
    } else if (ex.hits < ex.expectedCount) {
      notices.push(`豁免条目 "${ex.prefix}*" 命中 ${ex.hits} 处 < 预期计数 ${ex.expectedCount}——豁免登记疑似过时，ajv 升级后请复核预期计数`)
    }
  }
  return { problems, notices }
}

// ---------- 检查项 3：产物目录反向覆盖（漏声明方向） ----------

/**
 * 包目录下磁盘存在的顶层 dist* 目录必须被 files 至少一个条目覆盖（目录条目
 * "dist.worker/" 或同名精确条目 "dist"——归一化尾斜杠后全等判定）。glob 条目
 * 不视为目录覆盖（设计 D5 只认目录条目 / 同名精确条目——fail-closed）。
 */
function checkReverseCoverage(pkgDir, files) {
  const problems = []
  for (const entry of readdirSync(pkgDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith('dist')) continue
    const covered = files.some((f) => {
      if (f.includes('*')) return false
      return (f.endsWith('/') ? f.slice(0, -1) : f) === entry.name
    })
    if (!covered) {
      problems.push(
        [
          `产物目录 "${entry.name}/" 存在但未被 files 白名单覆盖`,
          `  ——未声明的产物不进 tarball（npm pack 静默跳过），消费方拿到的包缺该产物`,
          `  修复：发布产物则在 package.json files 补条目；非发布用途的构建目录改名（不得用 dist 前缀，见 C-proc-11）`,
        ].join('\n'),
      )
    }
  }
  return problems
}

// ---------- 检查项 4：workspace 依赖发布闭包（依赖可解析性） ----------

/**
 * pending changeset 集合：扫 .changeset/*.md frontmatter 的包名（`'<pkg>': patch`
 * 行）。目录缺失（tmpdir fixture / 未初始化）返回空集——空集只影响检查项 4 的
 * 「将随本次发布」信号，不是错误。
 */
function scanPendingChangesetPackages(changesetDir) {
  const pkgs = new Set()
  if (!existsSync(changesetDir)) return pkgs
  for (const e of readdirSync(changesetDir, { withFileTypes: true })) {
    if (!e.isFile() || !e.name.endsWith('.md') || e.name === 'README.md') continue
    const src = readFileSync(join(changesetDir, e.name), 'utf-8')
    const fm = src.match(/^---\r?\n([\s\S]*?)\r?\n---/)
    if (!fm) continue
    for (const line of fm[1].split(/\r?\n/)) {
      const m = line.match(/^["']?(@[\w.-]+\/[\w.-]+|[\w.-]+)["']?\s*:/)
      if (m) pkgs.add(m[1])
    }
  }
  return pkgs
}

/** workspace 包索引：packages/* 的 name → { dir, private }（检查项 4 的成员判定域） */
function indexWorkspacePackages(packagesDir) {
  const byName = new Map()
  if (!existsSync(packagesDir)) return byName
  for (const e of readdirSync(packagesDir, { withFileTypes: true })) {
    if (!e.isDirectory()) continue
    const pkgFile = join(packagesDir, e.name, 'package.json')
    if (!existsSync(pkgFile)) continue
    const pkg = JSON.parse(readFileSync(pkgFile, 'utf-8'))
    if (typeof pkg.name === 'string') {
      byName.set(pkg.name, { dir: dirname(pkgFile), private: pkg.private === true })
    }
  }
  return byName
}

/**
 * 检查项 4：dependencies / peerDependencies 中指向 workspace 内包的依赖 X，必须
 * 满足「registry 可解析」二选一：X 登记在 PUBLISHED_REGISTRY_PACKAGES（首次
 * publish 后人工登记——已发布 → registry 可解析）∨ X 有 pending changeset
 * （本次发布会发布）。两信号皆无 → 红。
 *
 * 信号误报风险（注释备案）：假绿仅限「清单错登未发布包」——禁预登纪律兜底；
 * 假红方向安全（X 已发布但清单漏登 → 红 → 按指引核对 npm 后登记即绿）。
 * devDependencies 不进 tarball 依赖树不查；外部依赖（ajv 等）registry 存在性
 * 零网络不可验，不在成员索引即跳过（与本脚本零第三方依赖取向一致）。
 *
 * @param {string} pkgDir 依赖方包目录
 * @param {Map<string, {dir: string, private: boolean}>} workspaceByName
 * @param {Set<string>} pendingPkgs scanPendingChangesetPackages 结果
 * @param {Set<string>} publishedPkgs 已发布包清单（默认 PUBLISHED_REGISTRY_PACKAGES；测试注入 fixture 集合）
 */
function checkDependencyClosure(pkgDir, workspaceByName, pendingPkgs, publishedPkgs = PUBLISHED_REGISTRY_PACKAGES) {
  const problems = []
  const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'))
  const deps = { ...(pkg.dependencies ?? {}), ...(pkg.peerDependencies ?? {}) }
  for (const name of Object.keys(deps)) {
    const ws = workspaceByName.get(name)
    if (!ws) continue
    if (ws.private) {
      problems.push(
        [
          `dependencies 中的 workspace 包 "${name}" 是 private 包（永不发布）——npm 消费方安装本包时依赖解析必失败`,
          `  修复：private 包不得进入 npm 发布包的 dependencies / peerDependencies；`,
          `  需要其能力则内联进构建产物（tsup noExternal）后从依赖声明移除`,
        ].join('\n'),
      )
      continue
    }
    if (publishedPkgs.has(name) || pendingPkgs.has(name)) continue
    problems.push(
      [
        `dependencies 中的 workspace 包 "${name}" 未登记进 check-publish-surface.mjs 的 PUBLISHED_REGISTRY_PACKAGES（未发布）也无 pending changeset（本次不会发布）`,
        `  ——publish 把 workspace:* 替换为 ^<version> 后 registry 无此包，npm install 解析 E404、tarball 装不上`,
        `  修复：为 ${name} 新增 changeset（格式对照 .changeset/ 现有条目；新包首发惯例 type=minor）后重跑本检查；`,
        `  若 ${name} 实际已发布（npm view 可查到版本），则把它登记进 PUBLISHED_REGISTRY_PACKAGES 清单`,
      ].join('\n'),
    )
  }
  return problems
}

// ---------- 检查项 5：exports 键集 ⊆ publishConfig.exports 键集（publish 整体替换漏同步） ----------

/**
 * 单星通配覆盖判定：key（顶层 exports 键，精确说明符或模式）的说明符匹配域是否为
 * pattern（publishConfig 键）匹配域的子集。Node exports 模式语义：模式只含单个
 * `*`，`*` 匹配任意串（含空串与斜杠）；根导出 "." 只认精确匹配（模式只匹配 ./
 * 子路径）。误红方向 = 安全（提示补条目），漏绿方向已被「前缀/后缀包含」判定封住。
 */
function exportsKeyCovers(pattern, key) {
  if (pattern === key) return true
  const star = pattern.indexOf('*')
  if (star === -1) return false
  if (key === '.') return false
  const prefix = pattern.slice(0, star)
  const suffix = pattern.slice(star + 1)
  const keyStar = key.indexOf('*')
  const keyPrefix = keyStar === -1 ? key : key.slice(0, keyStar)
  const keySuffix = keyStar === -1 ? '' : key.slice(keyStar + 1)
  return (
    key.startsWith(prefix) &&
    key.endsWith(suffix) &&
    keyPrefix.length + keySuffix.length >= prefix.length + suffix.length
  )
}

/**
 * 检查项 5：npm publish 时 publishConfig.exports 整体替换顶层 exports（npm docs
 * 语义，双形包的 npm 面载体）——替换面键集必须覆盖顶层声明的全部子入口，否则该
 * 子入口在 npm 安装态 ERR_PACKAGE_PATH_NOT_EXPORTED（subagent-core ./workflow 与
 * extension-protocol ./aggregation 等子入口同型事故的机器防线）。通配键按
 * exportsKeyCovers 语义兼容（./workflows/* 与发布面同形即覆盖）。publishConfig
 * 无 exports 键 = 无替换发生（顶层 exports 原样发布），不参与本检查。
 */
function checkExportsKeyCoverage(topExports, pubExports) {
  const problems = []
  if (!pubExports || typeof pubExports !== 'object') return problems
  const top = topExports && typeof topExports === 'object' ? topExports : {}
  const pubKeys = Object.keys(pubExports)
  for (const key of Object.keys(top)) {
    if (pubKeys.some((pub) => exportsKeyCovers(pub, key))) continue
    problems.push(
      [
        `顶层 exports 子入口 "${key}" 未被 publishConfig.exports 覆盖`,
        `  ——npm publish 时 publishConfig.exports 整体替换 exports，缺键子入口在 npm 安装态 ERR_PACKAGE_PATH_NOT_EXPORTED`,
        `  修复：在 publishConfig.exports 补同名条目（形态随包双形约定：dist ESM/CJS + types），或从顶层 exports 一并删除`,
      ].join('\n'),
    )
  }
  return problems
}

// ---------- 检查项 6：publishConfig 指针目标存在性（发布断链方向） ----------

/** 递归收集 exports 树里的全部字符串目标（标签按 Node 字段路径拼：exports["."].import） */
function collectExportTargets(node, label, out) {
  if (typeof node === 'string') {
    out.push({ field: label, target: node })
    return
  }
  if (!node || typeof node !== 'object') return
  for (const [k, v] of Object.entries(node)) {
    const child = k.startsWith('.') ? `${label}[${JSON.stringify(k)}]` : `${label}.${k}`
    collectExportTargets(v, child, out)
  }
}

/**
 * 检查项 6：publishConfig 的入口指针（main / module / types / exports）必须命中
 * 磁盘上的非空文件。指针相对包目录解析；exports 通配目标（含 `*`）按通配前的
 * 静态前缀目录判定（目录须存在且含 ≥1 文件——Node exports 模式语义下目标整体
 * 是路径模式，无法枚举具体文件）。publishConfig 缺席 = 无替换发生，不参与检查。
 */
function collectPublishConfigTargets(publishConfig) {
  const targets = []
  for (const field of ['main', 'module', 'types', 'typings', 'browser']) {
    if (typeof publishConfig[field] === 'string') targets.push({ field, target: publishConfig[field] })
  }
  if (publishConfig.exports && typeof publishConfig.exports === 'object') {
    collectExportTargets(publishConfig.exports, 'exports', targets)
  }
  return targets
}

/** 通配目标（含 `*`）的静态前缀目录判定：目录存在且含 ≥1 文件。 */
function wildcardPrefixDirOk(pkgDir, target) {
  const prefix = target.slice(0, target.indexOf('*'))
  const slash = prefix.lastIndexOf('/')
  const dir = join(pkgDir, slash === -1 ? '.' : prefix.slice(0, slash))
  return existsSync(dir) && statSync(dir).isDirectory() && listDirFiles(dir).length > 0
}

function wildcardTargetProblem(pkgDir, field, target) {
  if (wildcardPrefixDirOk(pkgDir, target)) return null
  return [
    `publishConfig.${field} 通配目标 "${target}" 的静态前缀目录在磁盘上不存在或为空（发布即断链）`,
    `  ——npm publish 不构建，盘上无该产物则 tarball 缺失该子入口`,
    `  修复：核对包内构建配置与产物目录名后改指针，或先构建出该产物再跑本检查`,
  ].join('\n')
}

function fileTargetProblem(pkgDir, field, target) {
  const abs = join(pkgDir, target)
  if (!existsSync(abs)) {
    return [
      `publishConfig.${field} 指向 "${target}" 在磁盘上不存在（npm 发布即断链）`,
      `  ——npm publish 不构建、照原样打包；指针缺失时消费方 import ERR_MODULE_NOT_FOUND`,
      `  修复：把指针改成实际产物（对照包内构建配置的输出名，如 tsup format=esm 产出 .js + .d.ts）`,
    ].join('\n')
  }
  const st = statSync(abs)
  if (!st.isFile() || st.size === 0) {
    return [
      `publishConfig.${field} 指向 "${target}" 不是非空文件（发布即断链）`,
      `  ——npm publish 照原样打包，指针指向目录/空文件时消费方 import 必失败`,
      `  修复：把指针改成实际产物文件（对照包内构建配置的输出名）`,
    ].join('\n')
  }
  return null
}

function checkPublishConfigTargets(pkgDir, publishConfig) {
  const problems = []
  if (!publishConfig || typeof publishConfig !== 'object') return problems
  for (const { field, target } of collectPublishConfigTargets(publishConfig)) {
    const problem = target.includes('*')
      ? wildcardTargetProblem(pkgDir, field, target)
      : fileTargetProblem(pkgDir, field, target)
    if (problem !== null) problems.push(problem)
  }
  return problems
}

// ---------- 体积估算（设计 D7 机器回显，不红） ----------

/** files 条目磁盘求和（目录递归 / glob 匹配 / 精确文件；幽灵条目自然跳过） */
function estimateFilesSize(pkgDir, files) {
  let total = 0
  for (const f of files) {
    if (f.startsWith('!')) continue // npm 排除语义条目：不参与求和（同 checkGhostEntries 注释）
    if (f.includes('*')) {
      const re = globToRegExp(f)
      for (const file of listDirFiles(pkgDir)) {
        if (re.test(relative(pkgDir, file))) total += statSync(file).size
      }
      continue
    }
    const abs = join(pkgDir, f)
    if (!existsSync(abs)) continue
    const st = statSync(abs)
    if (st.isFile()) total += st.size
    else if (st.isDirectory()) for (const file of listDirFiles(abs)) total += statSync(file).size
  }
  return total
}

// ---------- 聚合 ----------

/**
 * 全链路检查（rootDir 可注入——单测 fixture 落 tmpdir 用，CLI 默认真实仓库根）。
 * 返回 { guarded, failures, notices, warnings }：failures 非空 = 红（exit 1 语义）；
 * notices / warnings 不影响绿。
 */
function runGuard(rootDir) {
  const failures = []
  const notices = []
  const warnings = []
  const guarded = discoverGuardedPackages(join(rootDir, 'packages'))
  const workspaceByName = indexWorkspacePackages(join(rootDir, 'packages'))
  const pendingPkgs = scanPendingChangesetPackages(join(rootDir, '.changeset'))
  scanExtensionTsSourcePackages(rootDir, indexPrivatePackageNames(join(rootDir, 'packages')), warnings)
  for (const pkg of guarded) {
    const label = `✗ ${pkg.name}: `
    const pkgRel = relative(rootDir, pkg.dir)
    const pkgJson = JSON.parse(readFileSync(join(pkg.dir, 'package.json'), 'utf8'))
    for (const p of checkGhostEntries(pkg.dir, pkg.files, pkg.name)) failures.push(label + p)
    for (const p of checkReverseCoverage(pkg.dir, pkg.files)) failures.push(label + p)
    for (const p of checkDependencyClosure(pkg.dir, workspaceByName, pendingPkgs)) failures.push(label + p)
    for (const p of checkExportsKeyCoverage(pkgJson.exports, pkgJson.publishConfig?.exports)) failures.push(label + p)
    for (const p of checkPublishConfigTargets(pkg.dir, pkgJson.publishConfig)) failures.push(label + p)
    const bundleDir = join(pkg.dir, 'dist.bundle')
    if (existsSync(bundleDir) && statSync(bundleDir).isDirectory()) {
      const { problems, notices: probeNotices } = checkSelfContained(
        join(bundleDir, 'index.cjs'),
        'dist.bundle/index.cjs',
        pkgRel,
      )
      for (const p of problems) failures.push(label + p)
      notices.push(...probeNotices)
    }
    const bytes = estimateFilesSize(pkg.dir, pkg.files)
    if (bytes > SIZE_WARN_BYTES) {
      warnings.push(
        `${pkg.name}: files 条目磁盘求和 ${(bytes / 1024 / 1024).toFixed(2)}MB 超 5MB——触发设计 D7 重审（重审双档发布形态，docs/architecture/npm-publish-surface-guard.md §3.3 D7）`,
      )
    }
  }
  return { guarded, failures, notices, warnings }
}

// main()：CLI 直跑才执行（vitest import 纯函数导出时不触发扫描/exit）
function main() {
  const { guarded, failures, notices, warnings } = runGuard(ROOT)
  for (const w of warnings) console.log(`  ⚠ ${w}`)
  for (const n of notices) console.log(`  ℹ ${n}`)
  if (failures.length > 0) {
    for (const f of failures) console.error(f)
    console.error(
      `✗ 发布范围一致性未通过（${guarded.length} 个 dist 发布包扫描，${failures.length} 处红）——按上方修复指引处理后重跑 node scripts/check-publish-surface.mjs`,
    )
    process.exit(1)
  }
  console.log(`✓ 发布范围一致（${guarded.length} 个 dist 发布包：幽灵条目 / 产物目录反向覆盖 / 自包含探针 / workspace 依赖发布闭包 / exports 键集覆盖 / publishConfig 指针存在 全绿）`)
  process.exit(0)
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolvePath(process.argv[1])).href
if (isMain) main()
