#!/usr/bin/env node
/**
 * check-zero-mock-pool.mjs — 零特征共享池（isolate:false 双池）的清单派生与健康度检查。
 *
 * 机制背景（同负载 A/B 实证，测量纪律见 docs/TEST-STRATEGY.md「测试耗时优化方法」）：默认档测试按「零特征文件 →
 * 共享池（isolate:false，模块图与 worker 进程跨文件复用）；其余文件 → 隔离池
 * （isolate:true，每文件新进程）」分池执行。subagent-core / core / zcode-subagent-cli /
 * shared / subagent-engine-sdk 五包已接线（config 消费本表）；runtime / renderer 两包
 * 「已登记未接线」（候选清单与判据在册、config 不消费——占比与依据见 POOL_PKGS 注释）。
 * 共享池的准入判据是文件不含 mock / 共享可变状态硬特征——本脚本是该判据的唯一派生实现
 * （登记表只存结果，判据逻辑只在此处）。
 *
 * 四层判据（与 reeval 同源）：
 *   1. 静态特征扫描（七特征正则，vi.mock / vi.doMock / vi.resetModules /
 *      vi.useFakeTimers / vi.stubGlobal / process.env 直写 / globalThis 直写）——
 *      命中任一即污染源，禁止进池（漏判实例：core settings-store 被「正常 API 调用改写
 *      模块级单例」污染，静态扫描抓不到，故有第 4 层）；
 *   2. 门控排除——集成门控（import integration-gate）与真机 live 门控
 *      （ENGINE_CONFORMANCE_LIVE）文件一律不进池：其真实执行只发生在门控档，
 *      共享态语义从未验证，门控开启时也保持与分池前完全一致的隔离执行；
 *   3. main 收集范围对齐——共享池只从「默认档 main/isolated project 实际收集的文件」里
 *      选：所有登记包统一剔除 integration-fs-pool.json 成员（工厂 guardProjectSetup
 *      默认档注入的 exclude，门控档清空后文件须保持隔离执行），runtime 另剔除其 config
 *      登记的 REAL_PI_TESTS + INTEGRATION_TESTS 成员与 real-tests-map.json 真测文件
 *      （main 的 exclude 同源；real-pi 成员的门控在 fixture 内部、文件文本扫不出——
 *      session-manager-full-e2e 实例），renderer 另剔除 domain-map.json 登记的默认档
 *      排除文件（挂载渲染重型测试，默认档本就不收集，误入池 = 默认档凭空多跑文件；
 *      真测成员误入池 = 门控档被 shared 与 integration 双收集）。漏剔 = 同文件被两个
 *      project 双收集，用例双跑；
 *   4. 动态出场登记（registry 的 dynamicExclusions 表）——静态零特征但共享池实跑红过的
 *      文件出局进隔离池，附原因；池成员变更后必须重跑两轮全量动态验证（全绿 + junit
 *      用例名守恒）才能提交。
 *
 * 检查项（默认模式，红灯 = exit 1）：
 *   G1 结构：登记表 packages 覆盖七包、条目为字符串数组；
 *   G2 存在性：登记文件必须在盘上（改名/删除未同步登记 → 红）；
 *   G3 特征复扫：登记进池的文件命中任一静态特征 → 红（防静默污染：给池内文件新增
 *      vi.mock 等特征会让它在共享 worker 里污染同池邻居）；
 *   G4 门控复扫：登记进池的文件出现门控标记 → 红（门控文件禁共享，见判据 2）；
 *   G5 动态出场表：条目必须在盘上、仍属静态零特征且未被门控排除（否则登记过期 → 红）；
 *   G6 消费一致性：已接线包（wired，默认 true）的 vitest.config.ts 必须引用 zero-mock-pool
 *      加载器（池清单来自权威源派生，禁止手抄文件清单进 config）；
 *   G7 漂移方向：盘上新增零特征文件未登记 → 红（已接线包）/ 警告（已登记未接线包）。
 *      已接线五包：已接线的加速通道生效，漏登记 = 新测试静默掉回隔离池拿不到提速（「新测试
 *      自动入轨」裁决 2026-12-26）——红并提示 --update + 两轮全量动态验证契约。
 *      未接线包（runtime / renderer）：登记表只是候选清单、config 不消费，漏登记无实际损失，
 *      保持 warn（避免为未接线包强制跑 --update 制造无意义 diff）。
 *
 * 用法：
 *   node scripts/check-zero-mock-pool.mjs            # 检查（pre-commit / CI）
 *   node scripts/check-zero-mock-pool.mjs --update   # 按派生结果重写登记表
 *                                                    #（保留 dynamicExclusions；提交前
 *                                                    #  必须跑两轮全量动态验证）
 *   node scripts/check-zero-mock-pool.mjs --list     # 打印各包派生账目（只读）
 */
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(SCRIPT_DIR, '..')
const REGISTRY_PATH = path.join(ROOT, 'docs', 'testing', 'zero-mock-pool.json')

/** 池化包清单：name = 仓库包目录名（登记表键）；scanDirs = 该包默认档收集的测试目录；
 *  wired 缺省 = true（接线进该包 vitest.config 的 shared project）；显式 wired:false = 已登记未接线。
 *  runtime / renderer 两包为「已登记未接线」：候选清单与判据在册（判据 3 的 config/domain 对齐
 *  解析照常维护），但 config 不接线（G6 只查 wired 包）——
 *  - runtime：2026-10-28 首测净负（25/235、forks +0.9~1.3s）；2026-12-26 零特征占比升至 62/104 后
 *    按「shared isolate:false 无复位 + main 同 groupOrder 0 同池（worker 按 project 绑定互不串用）、
 *    main 保留 D10 isolate:false + 每文件复位」形态重测：模块图复用只再省 src 模块重复求值
 *    （62 文件子集 −0.72 CPU-s），D10 已吃掉 worker / transform 复用大头；project 边界固定开销
 *    （第 5 个 vite server + 3 次 worker 换新）≈ +2.1 CPU-s，清 TAIJI_* 直拉 vitest 交替 5 对全负
 *    （before 7.81–9.47 vs after 9.28–10.76 CPU-s，中位 +9.2%；全绿 + junit parity 零差异）。
 *  - renderer：2026-10-28 A/B 实证接线为净负收益（forks +0.6~2.5s / threads +2.9s，双 vite server
 *    固定开销 + 组串行化 > fork 复用收益；根因 = 零特征占比过低），且已切 vmThreads，零特征池
 *    对其不再是选项。
 *  重新接线判据：零特征文件数增长到 project 固定开销可摊（runtime ≈175 文件量级）或 vitest
 *  project 固定开销下降时，按 docs/TEST-STRATEGY.md「测试耗时优化方法」的同负载 A/B 方法重测。 */
const POOL_PKGS = [
  { name: 'subagent-core', scanDirs: ['src'] },
  { name: 'core', scanDirs: ['src'] },
  { name: 'zcode-subagent-cli', scanDirs: ['src', 'test'] },
  { name: 'shared', scanDirs: ['__tests__', 'src'] },
  { name: 'subagent-engine-sdk', scanDirs: ['src', 'test'] },
  { name: 'runtime', scanDirs: ['src', 'test', 'scripts'], wired: false },
  { name: 'renderer', scanDirs: ['src'], wired: false },
]

/** 静态污染特征（正则 + 排除理由）。判据与 reeval 七特征一致；vi.spyOn 有意不在列：
 *  spy 回调/局部对象是单测常态（不制造跨文件模块污染），按它排除会把池砍到不可用。 */
const FEATURES = [
  { mark: 'vi.mock', rx: /\bvi\.mock\(/, why: '模块 mock 工厂跨文件残留注册' },
  { mark: 'vi.doMock', rx: /\bvi\.doMock\(/, why: '惰性模块 mock 同上' },
  { mark: 'vi.resetModules', rx: /\bvi\.resetModules\(/, why: '清共享模块缓存，摧毁同池摊销前提' },
  { mark: 'vi.useFakeTimers', rx: /\bvi\.useFakeTimers\(/, why: '假时钟未复位时后续文件挂钟逻辑挂死' },
  { mark: 'vi.stubGlobal', rx: /\bvi\.stubGlobal\(/, why: '全局桩跨文件存活' },
  { mark: 'envWrite', rx: /process\.env\.[A-Za-z_]+\s*=[^=]/, why: 'env 直写跨文件存活' },
  { mark: 'globalWrite', rx: /globalThis\.[A-Za-z_]+\s*=[^=]/, why: 'globalThis 直写跨文件存活' },
]

/** 门控排除标记：门控文件的真实执行语义只在门控档验证过，禁止进共享池。 */
const GATES = [
  { mark: 'integration-gate', rx: /integration-gate/, why: '集成门控（TAIJI_TEST_INTEGRATION）文件' },
  { mark: 'live-gate', rx: /ENGINE_CONFORMANCE_LIVE/, why: '真机 live 门控文件' },
]

const EXCLUDED_DIR_NAMES = new Set(['node_modules', 'dist', 'test-results'])
const TEST_SUFFIX = '.test.ts'

const toPosix = (p) => p.split(path.sep).join('/')

/** 引号段（含开闭引号）的收尾下标：反斜杠成对跳过，命中配对引号止；未闭合到文末。 */
function quotedRunEnd(text, start) {
  const quote = text[start]
  let j = start + 1
  while (j < text.length) {
    if (text[j] === '\\') { j += 2; continue }
    j++
    if (text[j - 1] === quote) break
  }
  return j
}

/** 行注释收尾：换行符下标（未换行到文末）。 */
function lineCommentEnd(text, i) {
  while (i < text.length && text[i] !== '\n') i++
  return i
}

/** 块注释结束符之后的下标（越过闭合符）；未闭合到文末。 */
function blockCommentEnd(text, i) {
  i += 2
  while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++
  return Math.min(i + 2, text.length)
}

/** 摘除字符串字面量外的注释（形态同 check-vitest-guard.mjs）：注释里提到 vi.mock 不算特征。 */
function stripComments(text) {
  let out = ''
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    if (ch === '"' || ch === "'" || ch === '`') {
      const end = quotedRunEnd(text, i)
      out += text.slice(i, end)
      i = end
      continue
    }
    if (ch === '/' && text[i + 1] === '/') {
      i = lineCommentEnd(text, i)
      out += '\n'
      i++
      continue
    }
    if (ch === '/' && text[i + 1] === '*') {
      i = blockCommentEnd(text, i)
      continue
    }
    out += ch
    i++
  }
  return out
}

function isDirectory(p) {
  try {
    return statSync(p).isDirectory()
  } catch {
    return false
  }
}

/** 收集包内默认档测试文件（包内相对 posix 路径，已排序）。 */
function collectTestFiles(pkg) {
  const pkgRoot = path.join(ROOT, 'packages', pkg.name)
  const out = []
  for (const dir of pkg.scanDirs) {
    const base = path.join(pkgRoot, dir)
    if (!isDirectory(base)) continue
    const walk = (absDir) => {
      for (const name of readdirSync(absDir)) {
        const full = path.join(absDir, name)
        if (isDirectory(full)) {
          if (EXCLUDED_DIR_NAMES.has(name)) continue
          walk(full)
        } else if (name.endsWith(TEST_SUFFIX)) {
          out.push(toPosix(path.relative(pkgRoot, full)))
        }
      }
    }
    walk(base)
  }
  return out.sort()
}

/**
 * 判据 3（main 收集范围对齐）：返回该包默认档 main/isolated project 不收集的文件集合
 * （包内相对路径）——这些文件天然不是共享池候选（runtime 的 real-pi 尾组 / 集成门控组 /
 * 真测 / fs-pool 登记成员 / renderer 的 domain-map 默认档排除成员）。漏剔会导致同文件被
 * shared 与 real-pi/integration project 双收集（用例双跑），或默认档凭空多跑文件。
 */
function parseJsonFile(relPath) {
  return JSON.parse(readFileSync(path.join(ROOT, relPath), 'utf-8'))
}

/** 从 runtime vitest.config 文本提取一个数组声明的字符串成员（单一权威源 = runtime config）。 */
function extractRuntimeConfigArray(cfg, arrName) {
  const m = cfg.match(new RegExp(`const ${arrName} = \\[([\\s\\S]*?)\\] as const`))
  if (!m) {
    throw new Error(
      `[zero-mock-pool] 解析 packages/runtime/vitest.config.ts 的 ${arrName} 失败——数组声明形态变更，须同步本检查器的提取逻辑`,
    )
  }
  const items = [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1])
  // REAL_PI_TESTS 允许为空：2026-12-03 起全部 real-LLM equivalence 已迁 INTEGRATION_TESTS，
  // 数组按维护契约保留为空注册位（vitest.config.ts REAL_PI_TESTS 注释）；INTEGRATION_TESTS
  // 空才是提取漂移信号。
  if (arrName === 'INTEGRATION_TESTS' && items.length === 0) {
    throw new Error(`[zero-mock-pool] packages/runtime/vitest.config.ts 的 ${arrName} 提取为空——数组非空是现状事实，提取逻辑漂移`)
  }
  return items
}

/** runtime：config 登记组 + 真测文件（相对 runtime 包根）。 */
function runtimeMainExcludes() {
  // 从 config 文本提取 REAL_PI_TESTS / INTEGRATION_TESTS 数组成员（单一权威源 =
  // runtime config，与 main project 的 exclude 组装同源）。real-pi 成员的门控在
  // fixture 内部，文件文本无门控标记，静态扫描原理性抓不到，必须走 config 对齐。
  const cfg = readFileSync(path.join(ROOT, 'packages/runtime/vitest.config.ts'), 'utf-8')
  const out = [...extractRuntimeConfigArray(cfg, 'REAL_PI_TESTS'), ...extractRuntimeConfigArray(cfg, 'INTEGRATION_TESTS')]
  // 真测文件（main 的 exclude 同样并入 REAL_TEST_FILES）：默认档不被任何 project 收集，
  // 门控档由 integration project 收集——误入池 = 门控档 shared 与 integration 双收集。
  const realMap = parseJsonFile('docs/testing/real-tests-map.json')
  for (const entry of realMap.files ?? []) {
    const testFile = entry?.testFile
    if (typeof testFile === 'string' && testFile.startsWith('packages/runtime/')) {
      out.push(testFile.slice('packages/runtime/'.length))
    }
  }
  return out
}

/** renderer：domain-map.json（SSOT）登记的默认档排除文件（相对 renderer 包根）。 */
function rendererMainExcludes() {
  // domain-map.json（SSOT）登记的默认档排除文件：挂载渲染重型测试默认档不收集。
  // 与 test-guard/domain-exclusions.ts 的 loadDomainExclusions 同源同口径
  // （检查器为 .mjs，直接读 JSON 过滤包前缀）。
  const map = parseJsonFile('docs/testing/domain-map.json')
  const prefix = 'packages/renderer/'
  const out = new Set()
  for (const entry of Object.values(map.domains ?? {})) {
    for (const f of entry.files ?? []) {
      if (typeof f === 'string' && f.startsWith(prefix)) out.add(f.slice(prefix.length))
    }
  }
  return out
}

function mainPoolExcludes(pkg) {
  if (pkg.name === 'runtime') {
    // fs-pool 成员（与 shared / subagent-engine-sdk 分支同款）：默认档被工厂 guardProjectSetup
    // 注入的 exclude 排除，门控档须保持隔离执行。
    const fsPool = parseJsonFile('test-guard/integration-fs-pool.json')
    return new Set([...runtimeMainExcludes(), ...(fsPool.packages?.['packages/runtime'] ?? [])])
  }
  if (pkg.name === 'renderer') return rendererMainExcludes()
  // 判据 3 的 fs-pool 对齐（全部登记包统一生效）：integration-fs-pool.json 登记成员
  // （真文件系统协作测试，门控 TAIJI_TEST_INTEGRATION）默认档被 guardProjectSetup 的
  // FS_POOL_EXCLUDE 排除——默认档不收集的文件不是共享池候选：漏剔 = 池清单死条目；
  // 门控档 FS_POOL_EXCLUDE 清空后它会落进 isolate:false 共享态执行，违背判据 2
  // 「门控文件保持隔离执行」。五包已接线包（subagent-core / core / zcode-subagent-cli /
  // shared / subagent-engine-sdk）统一走本分支对齐。
  const map = parseJsonFile('test-guard/integration-fs-pool.json')
  return new Set(map.packages?.[`packages/${pkg.name}`] ?? [])
}

/**
 * 派生单包共享池候选：静态零特征 ∧ 无门控标记。
 * 返回逐文件账目（pool / gatedOut / featured / outOfMain），动态出场文件由调用方另行剔除。
 */
function derivePkg(pkg) {
  const pkgRoot = path.join(ROOT, 'packages', pkg.name)
  const outOfMain = mainPoolExcludes(pkg)
  const account = { pool: [], gatedOut: [], featured: [], outOfMain: [] }
  for (const rel of collectTestFiles(pkg)) {
    if (outOfMain.has(rel)) {
      account.outOfMain.push(rel)
      continue
    }
    const raw = readFileSync(path.join(pkgRoot, rel), 'utf-8')
    const text = stripComments(raw)
    const feats = FEATURES.filter((f) => f.rx.test(text)).map((f) => f.mark)
    if (feats.length > 0) {
      account.featured.push({ file: rel, feats })
      continue
    }
    const gates = GATES.filter((g) => g.rx.test(text)).map((g) => g.mark)
    if (gates.length > 0) {
      account.gatedOut.push({ file: rel, gates })
      continue
    }
    account.pool.push(rel)
  }
  return account
}

function loadRegistry() {
  if (!existsSync(REGISTRY_PATH)) return null
  return JSON.parse(readFileSync(REGISTRY_PATH, 'utf-8'))
}

// ── 派生与检查 ──────────────────────────────────────────────────────────────
const derived = new Map(POOL_PKGS.map((pkg) => [pkg.name, derivePkg(pkg)]))
const registry = loadRegistry()

if (registry === null) {
  console.error(
    `[zero-mock-pool] 登记表不存在：docs/testing/zero-mock-pool.json。` +
      `[FIX] 先跑 node scripts/check-zero-mock-pool.mjs --update 生成，再提交前完成两轮全量动态验证`,
  )
  process.exit(1)
}

const dynamicExclusions = Array.isArray(registry.dynamicExclusions) ? registry.dynamicExclusions : []
/** 动态出场集合（仓库相对路径 → 条目）。 */
const excludedMap = new Map(
  dynamicExclusions
    .filter((e) => e && typeof e.file === 'string')
    .map((e) => [e.file, e]),
)

if (process.argv.includes('--update')) {
  const next = {
    _meta: registry._meta,
    dynamicExclusions,
    packages: Object.fromEntries(
      POOL_PKGS.map((pkg) => {
        const excl = new Set(
          [...excludedMap.keys()].filter((f) => f.startsWith(`packages/${pkg.name}/`)),
        )
        return [pkg.name, derived.get(pkg.name).pool.filter((f) => !excl.has(`packages/${pkg.name}/${f}`))]
      }),
    ),
  }
  writeFileSync(REGISTRY_PATH, JSON.stringify(next, null, 2) + '\n')
  const counts = POOL_PKGS.map((pkg) => `${pkg.name}:${next.packages[pkg.name].length}`).join(' ')
  console.log(`[zero-mock-pool] 登记表已按派生结果重写（${counts}；dynamicExclusions ${dynamicExclusions.length} 条保留）`)
  console.log('[zero-mock-pool] 提交前必跑：已接线包（当前 subagent-core / core / zcode-subagent-cli / shared / subagent-engine-sdk）各两轮全量（TAIJI_SKIP_REAL_PI=1 pnpm test）全绿 + junit 用例名守恒')
  process.exit(0)
}

const failures = []
const warnings = []

for (const pkg of POOL_PKGS) {
  const registered = registry.packages?.[pkg.name]
  // G1 结构
  if (!Array.isArray(registered) || registered.length === 0) {
    failures.push(`G1 ${pkg.name}：登记表 packages.${pkg.name} 缺失或为空`)
    continue
  }
  if (registered.some((f) => typeof f !== 'string')) {
    failures.push(`G1 ${pkg.name}：登记条目必须是字符串路径`)
    continue
  }
  const pkgRoot = path.join(ROOT, 'packages', pkg.name)
  const derivedSet = new Set(derived.get(pkg.name).pool)
  for (const rel of registered) {
    // G2 存在性
    if (!existsSync(path.join(pkgRoot, rel))) {
      failures.push(
        `G2 ${pkg.name}：登记文件 "${rel}" 不在盘上——改名/移动/删除后未同步登记。[FIX] 跑 --update 重写登记表（并重跑两轮全量动态验证）`,
      )
      continue
    }
    const text = stripComments(readFileSync(path.join(pkgRoot, rel), 'utf-8'))
    // G3 特征复扫（防静默污染：池内文件新增 mock 特征 = 红）
    const feats = FEATURES.filter((f) => f.rx.test(text)).map((f) => f.mark)
    if (feats.length > 0) {
      failures.push(
        `G3 ${pkg.name}：池内文件 "${rel}" 命中静态特征 [${feats.join(',')}]——共享 worker 里的污染源。` +
          `[FIX] 从池移除该文件（--update）并重跑两轮全量动态验证；若特征可去（mock 移到隔离池文件），先迁文件再更新`,
      )
    }
    // G4 门控复扫
    const gates = GATES.filter((g) => g.rx.test(text)).map((g) => g.mark)
    if (gates.length > 0) {
      failures.push(
        `G4 ${pkg.name}：池内文件 "${rel}" 出现门控标记 [${gates.join(',')}]——门控文件禁止共享（门控档执行语义未在共享态验证）。` +
          `[FIX] 跑 --update（门控文件自动出局）并重跑两轮全量动态验证`,
      )
    }
  }
  // G7 漂移方向：零特征 ∧ 非门控 ∧ 非动态出场，但未登记
  const excl = new Set(
    [...excludedMap.keys()].filter((f) => f.startsWith(`packages/${pkg.name}/`)).map((f) => f.slice(`packages/${pkg.name}/`.length)),
  )
  const missing = [...derivedSet].filter((f) => !registered.includes(f) && !excl.has(f))
  if (missing.length > 0) {
    const preview = `${missing.slice(0, 3).map((f) => `"${f}"`).join(' ')}${missing.length > 3 ? ' …' : ''}`
    if (pkg.wired === false) {
      warnings.push(`G7 ${pkg.name}（已登记未接线）：${missing.length} 个零特征文件未登记（无实际损失，登记表仅供下次接线评估）：${preview}`)
    } else {
      failures.push(
        `G7 ${pkg.name}：${missing.length} 个零特征文件未登记——新测试掉回隔离池拿不到共享池提速（漏登记零特征文件 ${preview}）。` +
          `[FIX] 跑 node scripts/check-zero-mock-pool.mjs --update 重写登记表，并按维护契约对已接线五包各跑两轮全量动态验证` +
          `（TAIJI_SKIP_REAL_PI=1 pnpm test 全绿 + junit 用例名守恒）后同 commit 提交`,
      )
    }
  }
}

// G5 动态出场表：条目在盘上、仍属静态零特征、非门控（否则登记过期）
for (const entry of dynamicExclusions) {
  if (!entry || typeof entry.file !== 'string' || typeof entry.reason !== 'string' || entry.reason.length === 0) {
    failures.push('G5 dynamicExclusions：条目必须含非空 file 与 reason')
    continue
  }
  if (!existsSync(path.join(ROOT, entry.file))) {
    failures.push(`G5 动态出场条目 "${entry.file}" 不在盘上——文件已删除/改名。[FIX] 从 dynamicExclusions 移除该条目`)
    continue
  }
  const pkg = POOL_PKGS.find((p) => entry.file.startsWith(`packages/${p.name}/`))
  if (!pkg) {
    failures.push(`G5 动态出场条目 "${entry.file}" 不在池化七包内——登记错位。[FIX] 移除或改到正确包`)
    continue
  }
  const rel = entry.file.slice(`packages/${pkg.name}/`.length)
  const text = stripComments(readFileSync(path.join(ROOT, entry.file), 'utf-8'))
  const feats = FEATURES.filter((f) => f.rx.test(text)).map((f) => f.mark)
  const gates = GATES.filter((g) => g.rx.test(text)).map((g) => g.mark)
  if (feats.length > 0 || gates.length > 0) {
    failures.push(
      `G5 动态出场条目 "${entry.file}" 已命中静态特征 [${feats.join(',')}] 或门控 [${gates.join(',')}]——该文件本就被判据 1/2 排除，出场登记过期。` +
        `[FIX] 从 dynamicExclusions 移除该条目`,
    )
  }
  const registered = registry.packages?.[pkg.name] ?? []
  if (registered.includes(rel)) {
    failures.push(`G5 "${entry.file}" 同时在共享池与动态出场表——矛盾登记。[FIX] 跑 --update 重写登记表`)
  }
}

// G6 消费一致性：已接线（wired）包的 config 必须经加载器消费权威源；
// 未接线包（runtime/renderer，见 POOL_PKGS 注释）config 不引用属预期
for (const pkg of POOL_PKGS.filter((p) => p.wired !== false)) {
  const configPath = path.join(ROOT, 'packages', pkg.name, 'vitest.config.ts')
  if (!existsSync(configPath)) {
    failures.push(`G6 packages/${pkg.name}/vitest.config.ts 不存在`)
  } else if (!readFileSync(configPath, 'utf-8').includes('zero-mock-pool')) {
    failures.push(
      `G6 packages/${pkg.name}/vitest.config.ts 未引用 zero-mock-pool 加载器——共享池清单绕开了登记表权威源。` +
        `[FIX] 经 test-guard/zero-mock-pool.ts 的 loadZeroMockPool 派生 include，禁止手抄文件清单`,
    )
  }
}

// ── 输出 ───────────────────────────────────────────────────────────────────
if (process.argv.includes('--list')) {
  for (const pkg of POOL_PKGS) {
    const a = derived.get(pkg.name)
    console.log(`== ${pkg.name}: 默认档 ${a.pool.length + a.gatedOut.length + a.featured.length} 文件 = 池 ${a.pool.length} + 特征 ${a.featured.length} + 门控出局 ${a.gatedOut.length}${a.outOfMain.length > 0 ? ` + main 范围外 ${a.outOfMain.length}` : ''}`)
    for (const g of a.gatedOut) console.log(`   门控出局: ${g.file} (${g.gates.join(',')})`)
  }
  process.exit(failures.length > 0 ? 1 : 0)
}

if (failures.length > 0) {
  console.error(`[zero-mock-pool] 检查拦截：${failures.length} 项违规\n`)
  for (const f of failures) console.error(`  ✗ ${f}`)
  console.error('')
  console.error('[FIX] 权威源 = docs/testing/zero-mock-pool.json；判据与维护契约见该文件 _meta；')
  console.error('      清单更新 = node scripts/check-zero-mock-pool.mjs --update（提交前必须两轮全量动态验证）')
  process.exit(1)
}

const summary = POOL_PKGS.map((pkg) => {
  const registered = registry.packages[pkg.name]
  const a = derived.get(pkg.name)
  const tag = pkg.wired === false ? '（已登记未接线）' : ''
  return `${pkg.name}${tag} 池 ${registered.length}/${a.pool.length + a.gatedOut.length + a.featured.length}`
}).join(' | ')
for (const w of warnings) console.warn(`  ⚠ ${w}`)
console.log(
  `[zero-mock-pool] OK：${summary} | 动态出场 ${dynamicExclusions.length} 条——结构、存在性、特征复扫、门控复扫、消费方接线全部通过`,
)
