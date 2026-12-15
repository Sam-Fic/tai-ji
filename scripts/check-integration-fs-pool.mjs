#!/usr/bin/env node
/**
 * check-integration-fs-pool.mjs —— 真文件系统测试池登记表漂移检查。
 *
 * 权威源 = test-guard/integration-fs-pool.json（生成器 scripts/gen-integration-fs-pool.mjs，
 * 判据 = mkdtemp 闭包：测试文件本体或其一阶本地 import 的同仓文件命中 mkdtemp，二阶不扩）。
 * 实况扫描与生成器引用同一实现（scripts/integration-fs-pool-scan.mjs）——两处口径分叉会让
 * 登记表立刻红灯，本文件不做任何自有扫描。检查两条：
 *   1. 缺失：实况扫描发现命中闭包判据的测试文件但登记表没有 → 该文件此刻仍在默认单测里
 *      真跑（违反「单测只留 mock 型」裁决），红灯；恢复 = 重跑生成器并提交登记表。
 *   2. 过期：登记表内的文件已不存在或不再命中闭包判据 → 门控排除空转（无害但失真），红灯；
 *      恢复 = 重跑生成器并提交登记表。
 *
 * 用法：node scripts/check-integration-fs-pool.mjs
 */
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { scanFsPool } from './integration-fs-pool-scan.mjs'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const REGISTRY = join(REPO_ROOT, 'test-guard', 'integration-fs-pool.json')

const { packages: livePackages, warnings, packageCount } = scanFsPool(REPO_ROOT)

// 解析失败 WARN 只出声不改红绿：该条 import 判据退化为只查本体，生成器同口径，登记表可复现。
for (const w of warnings) console.error(`[fs-pool][WARN] ${w}`)
if (warnings.length > 0) {
  console.error(`[fs-pool] 共 ${warnings.length} 条解析失败（按忽略处理，判据退化只查本体；不影响红绿）`)
}

const live = new Set()
for (const [pkgDir, files] of Object.entries(livePackages)) {
  for (const f of files) live.add(`${pkgDir}/${f.rel}`)
}

let doc
try {
  doc = JSON.parse(readFileSync(REGISTRY, 'utf8'))
} catch {
  console.error('[fs-pool] 登记表缺失或不可解析：test-guard/integration-fs-pool.json')
  console.error('  恢复动作：node scripts/gen-integration-fs-pool.mjs 重新生成并提交。')
  process.exit(1)
}

const registered = new Set()
for (const [pkgDir, files] of Object.entries(doc.packages ?? {})) {
  for (const rel of files) registered.add(`${pkgDir}/${rel}`)
}

// 清单元数据自洽锁（G1-2 ②）：_meta.totalFiles 必须等于 packages 各清单长度之和。该数字是
// 文档/CI 读「集成池有多少件」的唯一入口；曾与实际登记差 1（425 vs 424）长期无人发现——
// 登记表本身有实况对账兜底，元数据没有。差一即红，恢复动作 = 重新生成登记表。
const declaredTotal = doc?._meta?.totalFiles
if (!Number.isInteger(declaredTotal) || declaredTotal !== registered.size) {
  failedMeta(declaredTotal, registered.size)
}
function failedMeta(declared, actual) {
  console.error(`[fs-pool] _meta.totalFiles=${JSON.stringify(declared)} 与登记表实际件数 ${actual} 不一致`)
  console.error('  恢复动作：node scripts/gen-integration-fs-pool.mjs 重新生成登记表（含 _meta）并同 commit 提交。')
  process.exit(1)
}

const missing = [...live].filter((p) => !registered.has(p)).sort()
// 过期 = 登记了但实况闭包判定不再命中（文件已删 / mkdtemp 挪走 / 闭包链断）——live 集合
// 已是全量判定结果，差集即过期，无需逐文件复检（与生成器逐字同源保证口径一致）。
const stale = [...registered].filter((p) => !live.has(p)).sort()

let failed = false
if (missing.length > 0) {
  failed = true
  console.error(`[fs-pool] 缺失登记 ${missing.length} 件（默认单测仍在真跑真 fs 用例）：`)
  for (const p of missing.slice(0, 20)) console.error(`  ${p}`)
  if (missing.length > 20) console.error(`  … 其余 ${missing.length - 20} 件`)
}
if (stale.length > 0) {
  failed = true
  console.error(`[fs-pool] 登记过期 ${stale.length} 件（文件已删或不再命中 mkdtemp 闭包判据）：`)
  for (const p of stale.slice(0, 20)) console.error(`  ${p}`)
  if (stale.length > 20) console.error(`  … 其余 ${stale.length - 20} 件`)
}
if (failed) {
  console.error('  恢复动作：node scripts/gen-integration-fs-pool.mjs 重新生成登记表并同 commit 提交。')
  process.exit(1)
}
console.log(`[fs-pool] OK：登记 ${registered.size} 件与实况一致（${packageCount} 包扫描完成）`)
