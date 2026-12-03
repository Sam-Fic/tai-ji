#!/usr/bin/env node
/**
 * gen-integration-fs-pool.mjs —— 真文件系统协作测试池登记表生成器。
 *
 * 背景（2026-12-03 用户裁决）：单测层只保留 mock 型测试；凡做真实文件读写的协作测试
 * （mkdtemp 临时目录族）整体迁入「门控集成池」——本地默认单测不收集、不付装载成本，
 * CI 与本地 `TAIJI_TEST_INTEGRATION=1` 时真跑。
 *
 * 入池判据（闭包，dev-0.13.8 测试耗时防劣化设计 §4 第 5 步）：测试文件自身含 mkdtemp，
 * 或它一阶本地 import 的同仓文件含 mkdtemp → 入池（helper 里集中 mkdtemp、测试文件只
 * import 的形态不再漏登记）。判定顺序 = 本体 MARKER 命中直接入池；否则解析一阶本地
 * import（相对路径 + 所属包 vite/vitest alias，解析失败该条忽略并 WARN）→ 任一被引
 * 文件含 MARKER 入池；二阶不扩。实现唯一同源在 scripts/integration-fs-pool-scan.mjs，
 * 本生成器不做任何自有扫描——检查器（check-integration-fs-pool.mjs）引用同一实现，
 * 两处口径分叉会让登记表立刻红灯。
 *
 * 产出：test-guard/integration-fs-pool.json（唯一权威登记表，相对仓库根的路径）。
 * 配套机器校验 = scripts/check-integration-fs-pool.mjs（登记表与实况漂移即红灯）。
 *
 * 用法：
 *   node scripts/gen-integration-fs-pool.mjs             # 全量扫描并写盘
 *   node scripts/gen-integration-fs-pool.mjs --dry-run   # 不写盘，对现登记表输出 diff
 *                                                        # （新增清单/受影响包统计；出现
 *                                                        # 收缩项 = 判据回归，exit 1）
 */
import { writeFileSync, readFileSync, existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { scanFsPool } from './integration-fs-pool-scan.mjs'

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const OUT = join(REPO_ROOT, 'test-guard', 'integration-fs-pool.json')
const dryRun = process.argv.includes('--dry-run')

const { packages, totalFiles, warnings, packageCount } = scanFsPool(REPO_ROOT)

for (const w of warnings) console.error(`[fs-pool][WARN] ${w}`)
if (warnings.length > 0) {
  console.error(`[fs-pool] 共 ${warnings.length} 条解析失败（按忽略处理，判据退化只查本体；不影响红绿）`)
}

if (dryRun) {
  let registered
  try {
    registered = JSON.parse(readFileSync(OUT, 'utf8')).packages ?? {}
  } catch {
    console.error(`[fs-pool] --dry-run 需要现登记表做对比基线，但 ${OUT} 缺失或不可解析。`)
    process.exit(1)
  }
  const registeredSet = new Set()
  for (const [pkgDir, files] of Object.entries(registered)) {
    for (const rel of files) registeredSet.add(`${pkgDir}/${rel}`)
  }
  const liveSet = new Set()
  for (const [pkgDir, files] of Object.entries(packages)) {
    for (const f of files) liveSet.add(`${pkgDir}/${f.rel}`)
  }

  const added = [...liveSet].filter((p) => !registeredSet.has(p)).sort()
  const shrunk = [...registeredSet].filter((p) => !liveSet.has(p)).sort()

  console.log(`[fs-pool][dry-run] 判据：测试文件本体或一阶本地 import 命中 mkdtemp（闭包，二阶不扩）`)
  console.log(`[fs-pool][dry-run] 总量：${registeredSet.size}（现登记） → ${liveSet.size}（新判据实况）`)
  const pkgDirOf = (() => {
    // 包键段数不固定（packages/x 两段 vs extensions/<group>/x 三段），不按斜杠数猜：
    // 从实况 packages 直接建 key → pkgDir 映射。
    const byKey = new Map()
    for (const [pkgDir, files] of Object.entries(packages)) {
      for (const f of files) byKey.set(`${pkgDir}/${f.rel}`, pkgDir)
    }
    return (key) => byKey.get(key) ?? key.slice(0, key.indexOf('/'))
  })()
  if (added.length > 0) {
    console.log(`[fs-pool][dry-run] 新增入池 ${added.length} 件：`)
    for (const key of added) {
      const pkgDir = pkgDirOf(key)
      const entry = packages[pkgDir].find((f) => `${pkgDir}/${f.rel}` === key)
      const reason =
        entry.hit === 'self' ? '本体 mkdtemp（此前未登记，属文件发现口径修正）' : `一阶 import 含 mkdtemp：${entry.via.join(', ')}`
      console.log(`  + ${key}`)
      console.log(`      ${reason}`)
    }
  } else {
    console.log('[fs-pool][dry-run] 新增入池：0 件')
  }
  const affected = new Map()
  for (const key of added) {
    const pkgDir = pkgDirOf(key)
    affected.set(pkgDir, (affected.get(pkgDir) ?? 0) + 1)
  }
  console.log(`[fs-pool][dry-run] 受影响包 ${affected.size} 个：`)
  for (const [pkgDir, n] of [...affected].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${String(n).padStart(4)}  ${pkgDir}`)
  }
  if (shrunk.length > 0) {
    console.error(`[fs-pool][dry-run] 收缩项 ${shrunk.length} 件——现登记文件在新判据下不再入池，属判据回归 bug，先修再扩容：`)
    for (const p of shrunk.slice(0, 20)) console.error(`  - ${p}`)
    if (shrunk.length > 20) console.error(`  … 其余 ${shrunk.length - 20} 件`)
    process.exit(1)
  }
  console.log(`[fs-pool][dry-run] 收缩项：0（现登记 ${registeredSet.size} 件在新判据下全部保持入池）`)
  process.exit(0)
}

const doc = {
  _meta: {
    purpose: '真文件系统协作测试池（mkdtemp 闭包判据）登记表：门控关闭时各包不收集这些文件，TAIJI_TEST_INTEGRATION=1 时真跑。入池判据 = 测试文件本体或其一阶本地 import 的同仓文件命中 mkdtemp（二阶不扩）；实现唯一同源 = scripts/integration-fs-pool-scan.mjs。生成器 = scripts/gen-integration-fs-pool.mjs；漂移检查 = scripts/check-integration-fs-pool.mjs；裁决与口径 = docs/TEST-STRATEGY.md「新写测试判据」（2026-12-03 用户裁决：单测只留 mock 型）与测试耗时防劣化设计 §4 第 5 步（闭包扩容，两轮动态验证后落盘）。',
    generatedAt: new Date().toISOString(),
    totalFiles,
  },
  packages: Object.fromEntries(Object.entries(packages).map(([pkgDir, files]) => [pkgDir, files.map((f) => f.rel)])),
}
writeFileSync(OUT, JSON.stringify(doc, null, 2) + '\n')
console.log(`[fs-pool] ${totalFiles} 个文件 / ${Object.keys(packages).length} 个包（扫描 ${packageCount} 包） → test-guard/integration-fs-pool.json`)
for (const [pkg, files] of Object.entries(packages).sort((a, b) => b[1].length - a[1].length).slice(0, 12)) {
  console.log(`  ${String(files.length).padStart(4)}  ${pkg}`)
}
