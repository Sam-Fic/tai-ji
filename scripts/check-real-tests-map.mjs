#!/usr/bin/env node
/**
 * check-real-tests-map.mjs —— @real-impl 注解与 real-tests-map.json 一致性检查。
 *
 * 六条校验（全部错误收集后汇总打印，任一失败 exit 1）：
 *   1. 注解路径存在（末尾 '/' 为目录前缀）
 *   2. 注解路径在测试静态 import 闭包内（spawn/动态目标走 DYNAMIC_IMPL_WHITELIST）
 *   3. 隔离层实现反向覆盖（findIsolatedImplFiles 必须被注解覆盖，例外走 ISOLATED_IMPL_WHITELIST）
 *   4. 正向发现漏注解（剥注释后的代码含集成门控字符串 / 在池内的测试文件必须带 @real-impl 注解）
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

export const DYNAMIC_IMPL_WHITELIST = {
  'packages/runtime/test/cli-error-envelope.integration.test.ts': {
    'packages/runtime/src/cli/index.ts': 'spawn tsx src/cli/index.ts 子进程（路径经字符串解析，非静态 import）',
  },
}

export const ISOLATED_IMPL_WHITELIST = {
  'packages/runtime/src/cli/resolver.ts': 'CLI 入口链，由 cli-error-envelope 真进程测试经 spawn index.ts 间接覆盖，无静态测试 import',
  'packages/runtime/src/index.ts': '进程入口 combo root，无单测 import',
  'packages/runtime/src/infra/git-executor.ts': 'git 执行器基础设施，真测经上层服务间接覆盖，当前无测试直接 import',
  'packages/runtime/src/services/comment/adapters/design/store.ts': 'comment design adapter 存储，当前无真测 import',
  'packages/runtime/src/services/git/git-change-trigger.ts': 'git 变更触发器，有 mock 型测试覆盖，无真测 import',
  'packages/runtime/src/services/ports/shell-runner.ts': 'shell-runner 端口接口 + isolation 依赖形态，真测经上层间接覆盖',
  'packages/runtime/src/infra/workflow-next/action-reply-io.ts': 'workflow-next 回执文件 IO 端口（dev 引入）：仅被 services/workflow-next/__tests__/workflow-next.test.ts 导入——该文件是 mock 为主 + 少量真实 tmpdir fs 的混合 bundle（未登记真测），IO 端口经真实 tmpdir fs 覆盖',
  'packages/runtime/src/infra/workflow-next/projection-io.ts': 'workflow-next 投影 IO 端口（dev 引入）：同 action-reply-io，仅被 workflow-next.test.ts（混合 bundle）导入并经真实 tmpdir fs 覆盖',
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
function validateAnnotatedImpls(entries, errors) {
  const graph = buildRuntimeImportGraph()
  const closureCache = new Map()
  const getClosure = (testFile) => {
    if (!closureCache.has(testFile)) {
      closureCache.set(testFile, computeTransitiveImports(graph, testFile))
    }
    return closureCache.get(testFile)
  }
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
function validateIsolatedImpls(entries, errors, info) {
  const isolatedFiles = findIsolatedImplFiles()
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

/** 4：正向发现漏注解（剥注释后含集成门控字符串 / 在池内的测试文件必须带注解）。 */
function validateUnannotatedTests(annotated, pool, errors) {
  for (const testFile of listRuntimeTestFiles()) {
    if (annotated.has(testFile)) continue
    const codeOnly = stripComments(readSourceSafe(path.join(ROOT, testFile)))
    const hasEnvToken = INTEGRATION_ENV_TOKENS.some((token) => codeOnly.includes(token))
    const inPool = pool.files.has(testFile)
    if (!hasEnvToken && !inPool) continue
    const reason = hasEnvToken ? '含集成门控字符串' : '在 integration-fs-pool.json 列表内'
    errors.push(`[4] 缺 @real-impl 注解：${testFile}（${reason}）`)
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

  const { implEntries, dynamicWhitelistHits } = validateAnnotatedImpls(entries, errors)
  const isolatedWhitelistHits = validateIsolatedImpls(entries, errors, info)

  const annotated = new Set(collectRealTests().map((entry) => entry.testFile))
  const pool = readRuntimePoolFiles()
  if (pool.error !== null) errors.push(`[4] ${pool.error}`)
  validateUnannotatedTests(annotated, pool, errors)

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
