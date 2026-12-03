#!/usr/bin/env node
/**
 * gen-integration-fs-pool.mjs —— 真文件系统协作测试池登记表生成器。
 *
 * 背景（2026-12-03 用户裁决）：单测层只保留 mock 型测试；凡做真实文件读写的协作测试
 * （mkdtemp 临时目录族）整体迁入「门控集成池」——本地默认单测不收集、不付装载成本，
 * CI 与本地 `TAIJI_TEST_INTEGRATION=1` 时真跑。判据 = 测试文件内出现 mkdtemp 调用
 * （与 test-quality 削减审计口径一致，全仓 363 件）。
 *
 * 产出：test-guard/integration-fs-pool.json（唯一权威登记表，相对仓库根的路径）。
 * 配套机器校验 = scripts/check-integration-fs-pool.mjs（登记表与实况漂移即红灯）。
 *
 * 用法：node scripts/gen-integration-fs-pool.mjs
 */
import { readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const OUT = join(REPO_ROOT, 'test-guard', 'integration-fs-pool.json')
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
    if (entry.isDirectory()) {
      walkTestFiles(full, base, out)
    } else if (/\.(test|spec)\.(ts|tsx|mjs)$/.test(entry.name)) {
      out.push({ abs: full, rel: full.slice(base.length + 1) })
    }
  }
}

const pool = {}
let total = 0
for (const root of WORKSPACE_ROOTS) {
  const rootDir = join(REPO_ROOT, root)
  if (!existsSync(rootDir)) continue
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const pkgDir = `${root}/${entry.name}`
    const pkgFile = join(REPO_ROOT, pkgDir, 'package.json')
    if (!existsSync(pkgFile)) continue
    const files = []
    walkTestFiles(join(REPO_ROOT, pkgDir), join(REPO_ROOT, pkgDir), files)
    const hits = files.filter((f) => MARKER.test(readFileSync(f.abs, 'utf8'))).map((f) => f.rel).sort()
    if (hits.length > 0) {
      pool[pkgDir] = hits
      total += hits.length
    }
  }
}

const doc = {
  _meta: {
    purpose: '真文件系统协作测试池（mkdtemp 判据）登记表：门控关闭时各包不收集这些文件，TAIJI_TEST_INTEGRATION=1 时真跑。生成器 = scripts/gen-integration-fs-pool.mjs；漂移检查 = scripts/check-integration-fs-pool.mjs；裁决与口径 = docs/TEST-STRATEGY.md「新写测试判据」（2026-12-03 用户裁决：单测只留 mock 型）。',
    generatedAt: new Date().toISOString(),
    totalFiles: total,
  },
  packages: pool,
}
writeFileSync(OUT, JSON.stringify(doc, null, 2) + '\n')
console.log(`[fs-pool] ${total} 个文件 / ${Object.keys(pool).length} 个包 → test-guard/integration-fs-pool.json`)
for (const [pkg, files] of Object.entries(pool).sort((a, b) => b[1].length - a[1].length).slice(0, 12)) {
  console.log(`  ${String(files.length).padStart(4)}  ${pkg}`)
}
