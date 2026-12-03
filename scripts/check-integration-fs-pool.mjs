#!/usr/bin/env node
/**
 * check-integration-fs-pool.mjs —— 真文件系统测试池登记表漂移检查。
 *
 * 权威源 = test-guard/integration-fs-pool.json（生成器 scripts/gen-integration-fs-pool.mjs，
 * 判据 mkdtemp）。检查两条：
 *   1. 缺失：实况扫描发现 mkdtemp 测试文件但登记表没有 → 该文件此刻仍在默认单测里真跑（违反
 *      「单测只留 mock 型」裁决），红灯；恢复 = 重跑生成器并提交登记表。
 *   2. 过期：登记表内的文件已不存在或不再含 mkdtemp → 门控排除空转（无害但失真），红灯；
 *      恢复 = 重跑生成器并提交登记表。
 *
 * 用法：node scripts/check-integration-fs-pool.mjs
 */
import { readdirSync, readFileSync, existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const REGISTRY = join(REPO_ROOT, 'test-guard', 'integration-fs-pool.json')
const WORKSPACE_ROOTS = ['packages', 'apps', 'extensions/taiji', 'extensions/universal', 'extensions/shared']
const MARKER = /mkdtemp(Sync)?\(/

function walkTestFiles(dir, base, out) {
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === 'test-results' || entry.name === 'dist') continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walkTestFiles(full, base, out)
    else if (/\.(test|spec)\.(ts|tsx|mjs)$/.test(entry.name)) out.push(full.slice(base.length + 1))
  }
}

const live = new Set()
for (const root of WORKSPACE_ROOTS) {
  const rootDir = join(REPO_ROOT, root)
  if (!existsSync(rootDir)) continue
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const pkgDir = `${root}/${entry.name}`
    if (!existsSync(join(REPO_ROOT, pkgDir, 'package.json'))) continue
    const files = []
    walkTestFiles(join(REPO_ROOT, pkgDir), join(REPO_ROOT, pkgDir), files)
    for (const rel of files) {
      if (MARKER.test(readFileSync(join(REPO_ROOT, pkgDir, rel), 'utf8'))) live.add(`${pkgDir}/${rel}`)
    }
  }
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

const missing = [...live].filter((p) => !registered.has(p)).sort()
const stale = [...registered].filter((p) => {
  const abs = join(REPO_ROOT, p)
  if (!existsSync(abs)) return true
  return !MARKER.test(readFileSync(abs, 'utf8'))
}).sort()

let failed = false
if (missing.length > 0) {
  failed = true
  console.error(`[fs-pool] 缺失登记 ${missing.length} 件（默认单测仍在真跑真 fs 用例）：`)
  for (const p of missing.slice(0, 20)) console.error(`  ${p}`)
  if (missing.length > 20) console.error(`  … 其余 ${missing.length - 20} 件`)
}
if (stale.length > 0) {
  failed = true
  console.error(`[fs-pool] 登记过期 ${stale.length} 件（文件已删或不再含 mkdtemp）：`)
  for (const p of stale.slice(0, 20)) console.error(`  ${p}`)
  if (stale.length > 20) console.error(`  … 其余 ${stale.length - 20} 件`)
}
if (failed) {
  console.error('  恢复动作：node scripts/gen-integration-fs-pool.mjs 重新生成登记表并同 commit 提交。')
  process.exit(1)
}
console.log(`[fs-pool] OK：登记 ${registered.size} 件与实况一致（30 包扫描完成）`)
