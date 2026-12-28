#!/usr/bin/env node
/**
 * check-real-tests-map.mjs —— @real-impl 注解与 real-tests-map.json 一致性检查。
 *
 * 六条校验（全部错误收集后汇总打印，任一失败 exit 1）：
 *   1. 注解路径存在（末尾 '/' 为目录前缀）
 *   2. 注解路径在测试静态 import 闭包内（spawn/动态目标走 DYNAMIC_IMPL_WHITELIST）
 *   3. 隔离层实现反向覆盖（findIsolatedImplFiles 必须被注解覆盖，例外走 ISOLATED_IMPL_WHITELIST）
 *   4. 正向发现漏注解（剥注释后的代码含集成门控字符串 / 在池内 / 命中静态真实 IO 信号
 *      的测试文件必须带 @real-impl 注解；命中时报错附候选 impl 列表可粘贴成注解）
 *   5. map 缺失 fail-fast（提示先运行 gen-real-tests-map.mjs）
 *   6. map 过期双向检查（现扫结果 vs 磁盘 map，忽略 generatedAt）
 *
 * 用法：node scripts/check-real-tests-map.mjs
 */
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { stripComments } from './lib/strip-comments.mjs'
import {
  ROOT,
  MAP_PATH,
  toRepoRel,
  toRuntimeRel,
  listRuntimeTestFiles,
  loadRealTestsMap,
  collectRealTests,
  buildRealTestsMap,
  buildRuntimeImportGraph,
  findIsolatedImplFiles,
  computeTransitiveImports,
} from './lib/real-tests-core.mjs'

const POOL_PATH = path.join(ROOT, 'test-guard/integration-fs-pool.json')
const POOL_PACKAGE_KEY = 'packages/runtime'
const INTEGRATION_ENV_TOKENS = ['INTEGRATION_TESTS_ENABLED', 'TAIJI_TEST_INTEGRATION']

/**
 * 静态真实 IO 信号（判据 4 的第三来源，「新测试自动入轨」的运行时侧入口）：
 * 测试文件静态 import 下表模块并调用真实 IO 能力即视为真测形态——默认档 main 会收集
 * 未注解的测试文件，真 IO 用例留在默认单测层违背「单测只留 mock 型」裁决，必须拆出
 * *.real.test.ts 并加 @real-impl 注解（误报走 STATIC_IO_WHITELIST 逐条豁免）。
 *
 * 判据边界（为什么这样切）：
 * - 只查「import 了该模块 + 代码命中写/启动/监听 API」两条件同时成立：只读导入
 *   （readFileSync / readdirSync / statSync / existsSync）与 os.tmpdir 等非表模块不触发；
 * - 被 vi.mock / vi.doMock 同名模块（含 node: 前缀与 fs/promises 变体）拦截的族不报——
 *   mock 掉的模块不触达真实 IO；
 * - mkdtemp(Sync) 另有 integration-fs-pool 闭包判据守门（判据 4 的在池分支），这里仍留在
 *   fs 写系 API 表内：两条判据独立各自守门，漏一边另一条仍能拦。
 */
const STATIC_REAL_IO_SIGNALS = [
  {
    id: 'fs 写系 API',
    moduleSpec: /^(?:node:)?fs(?:\/promises)?$/,
    mockedBy: /^(?:node:)?fs(?:\/promises)?$/,
    api: /\b(?:writeFile(?:Sync)?|appendFile(?:Sync)?|mkdir(?:Sync)?|rm(?:Sync)?|rmdir(?:Sync)?|unlink(?:Sync)?|rename(?:Sync)?|copyFile(?:Sync)?|cp(?:Sync)?|chmod(?:Sync)?|chown(?:Sync)?|symlink(?:Sync)?|link(?:Sync)?|truncate(?:Sync)?|mkdtemp(?:Sync)?|watch|watchFile(?:Sync)?|createWriteStream|open|openSync|writeSync|ftruncateSync|writevSync)\s*\(/,
  },
  {
    id: 'child_process spawn/exec',
    moduleSpec: /^(?:node:)?child_process$/,
    mockedBy: /^(?:node:)?child_process$/,
    api: /\b(?:spawn|spawnSync|exec|execSync|execFile|execFileSync|fork)\s*\(/,
  },
  {
    id: 'net/http 监听',
    moduleSpec: /^(?:node:)?(?:net|http|https)$/,
    mockedBy: /^(?:node:)?(?:net|http|https)$/,
    api: /\.listen\s*\(|\bcreateServer\s*\(/,
  },
]

/**
 * 静态真实 IO 信号误报豁免（逐条理由，风格同 ISOLATED_IMPL_WHITELIST）。
 * 仅抑制判据 4 的静态 IO 信号分支；env 门控字符串 / fs-pool 成员仍须 @real-impl 注解。
 */
export const STATIC_IO_WHITELIST = {
  'packages/runtime/src/services/session/__tests__/attachment-store.test.ts':
    '存量默认档测试（初始导入基线，非本次合并欠账）：fs 经 vi.mock(\'node:fs\', importOriginal) 透传（按判据「被 vi.mock 形态」不计 fs 信号）；唯一剩余命中 = 单条 FIFO 造景 spawnSync(\'mkfifo\')（夹具工具调用，非被测真进程行为）。保留默认档覆盖，不迁真测池',
}

const IMPORT_SPECIFIER_PATTERNS = [
  /\bfrom\s*[\x27\x22]([^'"]+)[\x27\x22]/g,
  /\bimport\s*[\x27\x22]([^'"]+)[\x27\x22]/g,
  /\bimport\s*\(\s*[\x27\x22]([^'"]+)[\x27\x22]\s*\)/g,
  /\brequire\s*\(\s*[\x27\x22]([^'"]+)[\x27\x22]\s*\)/g,
]
const MOCK_SPECIFIER_PATTERNS = [/\bvi\.(?:mock|doMock)\s*\(\s*[\x27\x22]([^'"]+)[\x27\x22]/g]

function collectSpecifiersByPatterns(code, patterns) {
  const specs = new Set()
  for (const rx of patterns) {
    for (const match of code.matchAll(rx)) specs.add(match[1])
  }
  return specs
}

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

/**
 * 把字符串 / 模板字面量替换成空串（保留其余代码结构）。
 * 为什么需要：真实代码片段常被当作 fixture 写进字符串（如「扫描器识别 writeFileSync」的
 * 测试），不遮掉会把纯 mock/纯逻辑测试误判成真测。
 */
function maskStringLiterals(code) {
  let out = ''
  let i = 0
  while (i < code.length) {
    const ch = code[i]
    if (ch === '"' || ch === "'" || ch === '`') {
      i = quotedRunEnd(code, i)
      out += ' '
      continue
    }
    out += ch
    i++
  }
  return out
}

/** 检测剥注释代码里的静态真实 IO 信号，返回命中的信号 id 列表（空 = 无信号）。 */
export function detectStaticRealIoSignals(codeOnly) {
  const imports = collectSpecifiersByPatterns(codeOnly, IMPORT_SPECIFIER_PATTERNS)
  const mocks = collectSpecifiersByPatterns(codeOnly, MOCK_SPECIFIER_PATTERNS)
  const codeMasked = maskStringLiterals(codeOnly)
  const hits = []
  for (const signal of STATIC_REAL_IO_SIGNALS) {
    if (![...imports].some((spec) => signal.moduleSpec.test(spec))) continue
    if ([...mocks].some((spec) => signal.mockedBy.test(spec))) continue
    if (!signal.api.test(codeMasked)) continue
    hits.push(signal.id)
  }
  return hits
}

export const DYNAMIC_IMPL_WHITELIST = {
  'packages/runtime/test/cli-error-envelope.integration.test.ts': {
    'packages/runtime/src/cli/index.ts': 'spawn tsx src/cli/index.ts 子进程（路径经字符串解析，非静态 import）',
  },
}

export const ISOLATED_IMPL_WHITELIST = {
  'packages/runtime/src/cli/resolver.ts': 'CLI 入口链，由 cli-error-envelope 真进程测试经 spawn index.ts 间接覆盖，无静态测试 import',
  'packages/runtime/src/index.ts': '进程入口 combo root，无单测 import',
  'packages/runtime/src/infra/git-executor.ts': 'git 执行器基础设施，真测经上层服务间接覆盖，当前无测试直接 import',
  'packages/runtime/src/services/git/git-change-trigger.ts': 'git 变更触发器，有 mock 型测试覆盖，无真测 import',
  'packages/runtime/src/services/ports/shell-runner.ts': 'shell-runner 端口接口 + isolation 依赖形态，真测经上层间接覆盖',
  // ── update/pi 域（l1-update-download 自 main update/ 整迁）：fs/tar 触达是文件落盘域本质，
  // pi 下载链无真测（网络面属真实环境），行为面由 C-RTU-2 探针真机断言；download 域实现已
  // 经 download-asset.test.ts / preloaded.test.ts 的 @real-impl 注解覆盖，不在本表 ──
  'packages/runtime/src/services/update/pi/pi-runtime-cache.ts': 'pi 包 SRI 安装（tar 解压+回执落盘），下载链由探针覆盖',
  'packages/runtime/src/services/update/pi/read-regular-file.ts': 'FIFO 防挂死 lstat 前置读，防护形态同 main 侧原实现',
  // ── update/state 域（l1-update-state）：autocheck.ts 的 setTimeout 是 ADR-0190 白名单④产品功能定时
  // （30s 首查 + 15min 周期）的默认 AutoCheckTimer 实现，调度推进经注入 timer 承载，
  // mock 型默认档 autocheck.test.ts 直接覆盖，无真进程/真 IO 形态；update-state.ts /
  // disk-facts.ts 已由 update-state.test.ts 的 @real-impl 注解覆盖，不在本表 ──
  'packages/runtime/src/services/update/state/autocheck.ts': '产品定时白名单④默认 timer 实现（30s 首查+15min 周期），注入 timer 承载调度，mock 默认档测试覆盖',
}

function isDirPrefix(impl) {
  return impl.endsWith('/')
}

function implCoversFile(impl, file) {
  return isDirPrefix(impl) ? file.startsWith(impl) : file === impl
}

function implCoveredByClosure(impl, closure) {
  if (isDirPrefix(impl)) {
    for (const file of closure) {
      if (file.startsWith(impl)) return true
    }
    return false
  }
  return closure.has(impl)
}

function readRuntimePoolFiles() {
  if (!fs.existsSync(POOL_PATH)) {
    return { files: new Set(), error: `无法读取 ${path.relative(ROOT, POOL_PATH)}（文件缺失）` }
  }
  let parsed
  try {
    parsed = JSON.parse(fs.readFileSync(POOL_PATH, 'utf8'))
  } catch (err) {
    return { files: new Set(), error: `无法解析 ${path.relative(ROOT, POOL_PATH)}：${err.message}` }
  }
  const list = parsed?.packages?.[POOL_PACKAGE_KEY]
  if (!Array.isArray(list)) {
    return { files: new Set(), error: `${path.relative(ROOT, POOL_PATH)} 缺少 packages["${POOL_PACKAGE_KEY}"] 列表` }
  }
  const files = new Set(list.map((rel) => `${POOL_PACKAGE_KEY}/${String(rel).replace(/^\.\//, '')}`))
  return { files, error: null }
}

/** 校验注解路径存在（判据 1）：目录前缀要求存在且是目录，普通路径要求存在。 */
function validateImplPathExists(testFile, impl, errors) {
  const abs = path.join(ROOT, impl)
  if (isDirPrefix(impl)) {
    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
      errors.push(`[1] 注解路径不存在（目录）：${testFile} → ${impl}`)
    }
    return
  }
  if (!fs.existsSync(abs)) {
    errors.push(`[1] 注解路径不存在：${testFile} → ${impl}`)
  }
}

/** 校验单个测试条目的 impl 列表（判据 1 + 2），返回本条计数。 */
function validateEntryImpls(entry, ctx) {
  const { testFile } = entry
  const implList = Array.isArray(entry.impl) ? entry.impl : []
  let implEntries = 0
  let dynamicWhitelistHits = 0
  for (const rawImpl of implList) {
    implEntries += 1
    const impl = toRepoRel(rawImpl)
    validateImplPathExists(testFile, impl, ctx.errors)

    const whitelistReason = DYNAMIC_IMPL_WHITELIST[testFile]?.[impl]
    if (whitelistReason !== undefined) {
      dynamicWhitelistHits += 1
      continue
    }
    const closure = ctx.getClosure(testFile)
    if (!implCoveredByClosure(impl, closure)) {
      ctx.errors.push(`[2] 注解路径不在测试 import 闭包内：${testFile} → ${impl}`)
    }
  }
  return { implEntries, dynamicWhitelistHits }
}

/** 判据 1 + 2：注解路径存在 + 在测试静态 import 闭包内。 */
function validateAnnotatedImpls(entries, getClosure, errors) {
  const ctx = { errors, getClosure }
  let implEntries = 0
  let dynamicWhitelistHits = 0
  for (const entry of entries) {
    const counts = validateEntryImpls(entry, ctx)
    implEntries += counts.implEntries
    dynamicWhitelistHits += counts.dynamicWhitelistHits
  }
  return { implEntries, dynamicWhitelistHits }
}

/** 3：反向覆盖隔离层实现（白名单放行计入 info）。 */
function validateIsolatedImpls(entries, isolatedFiles, errors, info) {
  let isolatedWhitelistHits = 0
  const allImpls = entries.flatMap((entry) => (Array.isArray(entry.impl) ? entry.impl.map(toRepoRel) : []))
  for (const file of isolatedFiles) {
    if (allImpls.some((impl) => implCoversFile(impl, file))) continue
    const reason = ISOLATED_IMPL_WHITELIST[file]
    if (reason !== undefined) {
      isolatedWhitelistHits += 1
      info.push(`隔离层白名单放行：${file} — ${reason}`)
      continue
    }
    errors.push(`[3] 隔离层实现无 @real-impl 注解覆盖：${file}`)
  }
  return isolatedWhitelistHits
}

function readSourceSafe(abs) {
  try {
    return fs.readFileSync(abs, 'utf8')
  } catch {
    // 读取失败不阻断其余文件扫描；后续条件按无内容处理
    return ''
  }
}

/**
 * 判据 4 的候选 impl：测试静态 import 闭包 ∩ 隔离层实现文件集合（runtime 相对路径）。
 * 报错里直接渲染成可粘贴的 `@real-impl` 注解，新增真测不用手工翻实现清单。
 */
function candidateRealImpls(testFile, closure, isolatedFiles) {
  const set = closure ?? computeTransitiveImports(buildRuntimeImportGraph(), testFile)
  return isolatedFiles.filter((file) => set.has(file)).map(toRuntimeRel)
}

/** 4：正向发现漏注解（剥注释后含集成门控字符串 / 在池内 / 命中静态真实 IO 信号）。 */
function validateUnannotatedTests(annotated, pool, getClosure, isolatedFiles, errors) {
  for (const testFile of listRuntimeTestFiles()) {
    if (annotated.has(testFile)) continue
    const codeOnly = stripComments(readSourceSafe(path.join(ROOT, testFile)))
    const reasons = []
    if (INTEGRATION_ENV_TOKENS.some((token) => codeOnly.includes(token))) reasons.push('含集成门控字符串')
    if (pool.files.has(testFile)) reasons.push('在 integration-fs-pool.json 列表内')
    const staticSignals =
      STATIC_IO_WHITELIST[testFile] === undefined ? detectStaticRealIoSignals(codeOnly) : []
    if (staticSignals.length > 0) reasons.push(`静态真实 IO 信号（${staticSignals.join(' / ')}）`)
    if (reasons.length === 0) continue
    const candidates = candidateRealImpls(testFile, getClosure(testFile), isolatedFiles)
    const hint =
      candidates.length > 0
        ? `候选 impl：/** @real-impl ${candidates.join(', ')} */（可直接粘贴到文件首行；不含实际被测实现时按实际补全）`
        : '候选 impl：无（闭包内未命中隔离层实现——若确认是真测请手工注解实际被测实现；若为误报登记 STATIC_IO_WHITELIST 并写明理由）'
    errors.push(`[4] 缺 @real-impl 注解：${testFile}（${reasons.join('；')}）。${hint}`)
  }
}

/** 比对单个测试条目的现扫 impl 集与磁盘 impl 集。 */
function compareFreshEntry(testFile, freshImpls, diskMap, errors) {
  if (!diskMap.has(testFile)) {
    errors.push(`[6] map 缺失条目（现扫存在）：${testFile} — 请运行 node scripts/gen-real-tests-map.mjs`)
    return
  }
  const diskImpls = diskMap.get(testFile)
  for (const impl of freshImpls) {
    if (!diskImpls.has(impl)) {
      errors.push(`[6] map 缺失 impl：${testFile} → ${impl}`)
    }
  }
  for (const impl of diskImpls) {
    if (!freshImpls.has(impl)) {
      errors.push(`[6] map 过期/多余 impl：${testFile} → ${impl}`)
    }
  }
}

/** 6：map 过期双向检查（忽略 generatedAt）。 */
function validateMapFreshness(entries, errors) {
  const fresh = buildRealTestsMap()
  const freshMap = new Map(fresh.files.map((entry) => [entry.testFile, new Set(entry.impl.map(toRepoRel))]))
  const diskMap = new Map(entries.map((entry) => [entry.testFile, new Set((entry.impl ?? []).map(toRepoRel))]))

  for (const [testFile, freshImpls] of freshMap) {
    compareFreshEntry(testFile, freshImpls, diskMap, errors)
  }
  for (const testFile of diskMap.keys()) {
    if (!freshMap.has(testFile)) {
      errors.push(`[6] map 多余条目（现扫不存在）：${testFile}`)
    }
  }
}

/**
 * 执行全部校验，返回结构化结果（不打印、不退出），供测试复用。
 * @returns {{ errors: string[], info: string[], stats: Record<string, number> }}
 */
export function validateRealTestsMap() {
  const errors = []
  const info = []

  if (!fs.existsSync(MAP_PATH)) {
    return {
      errors: [
        `${path.relative(ROOT, MAP_PATH)} 缺失，请先运行 node scripts/gen-real-tests-map.mjs`,
      ],
      info,
      stats: { mapFiles: 0, implEntries: 0, dynamicWhitelistHits: 0, isolatedWhitelistHits: 0 },
    }
  }

  const map = loadRealTestsMap()
  const entries = map.files

  const graph = buildRuntimeImportGraph()
  const closureCache = new Map()
  const getClosure = (testFile) => {
    if (!closureCache.has(testFile)) {
      closureCache.set(testFile, computeTransitiveImports(graph, testFile))
    }
    return closureCache.get(testFile)
  }
  const { implEntries, dynamicWhitelistHits } = validateAnnotatedImpls(entries, getClosure, errors)
  const isolatedFiles = findIsolatedImplFiles()
  const isolatedWhitelistHits = validateIsolatedImpls(entries, isolatedFiles, errors, info)

  const annotated = new Set(collectRealTests().map((entry) => entry.testFile))
  const pool = readRuntimePoolFiles()
  if (pool.error !== null) errors.push(`[4] ${pool.error}`)
  validateUnannotatedTests(annotated, pool, getClosure, isolatedFiles, errors)

  validateMapFreshness(entries, errors)

  return {
    errors,
    info,
    stats: {
      mapFiles: entries.length,
      implEntries,
      dynamicWhitelistHits,
      isolatedWhitelistHits,
    },
  }
}

function main() {
  const result = validateRealTestsMap()
  for (const line of result.info) {
    process.stdout.write(`[real-tests-map] ${line}\n`)
  }
  if (result.errors.length > 0) {
    for (const line of result.errors) {
      process.stderr.write(`[real-tests-map] FAIL ${line}\n`)
    }
    process.stderr.write(`[real-tests-map] FAILED：${result.errors.length} 条错误\n`)
    process.exit(1)
  }
  const { mapFiles, implEntries, dynamicWhitelistHits, isolatedWhitelistHits } = result.stats
  process.stdout.write(
    `[real-tests-map] OK ${mapFiles} 个注解测试文件 / ${implEntries} 条 impl 映射；动态白名单 ${dynamicWhitelistHits} 条；隔离层白名单 ${isolatedWhitelistHits} 条\n`,
  )
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main()
}
