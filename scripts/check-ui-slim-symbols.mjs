#!/usr/bin/env node
/**
 * check-ui-slim-symbols.mjs —— ui-slim shim 符号对账机检。
 *
 * 背景：packages/renderer/src/__tests__/helpers/ui-slim.ts 是裸 '@taiji/ui' 的测试侧瘦入口
 * （vitest.config.ts 正则精确命中；子路径 '@taiji/ui/xxx' 不经 shim）。vite ssr 转译下
 * 「import 了 shim 未导出的符号」是**静默 undefined**（非 import 期报错）——reka-ui-slim
 * 的「缺导出 import 期即报错」fail-fast 假设对 vite 转译模块不成立，缺口只能靠本检查拦。
 *
 * 对账口径（单一权威源 = 双侧扫描派生，无手抄清单）：
 *   需求面 = packages/renderer/src ∪ packages/ui/src 全部 .ts/.vue 中
 *           `import {…} from '@taiji/ui'` / `export {…} from '@taiji/ui'`（含多行）的具名符号
 *           （type 修饰剥离；`A as B` 取源名 A；export * 不带具名 = 拒绝，barrel 化信号）；
 *   供给面 = ui-slim.ts 的具名 export（含 `default as X` 与 type 导出）+ UI_PACKAGE_NAME。
 *   需求 − 供给 ≠ ∅ → FAIL（exit 1，逐符号列出补法）。
 *
 * 触发：pre-commit 按 staged 路径（renderer|ui 的 src / renderer vitest.config.ts /
 * ui-slim.ts 本体）触发；CI 无需单列（pre-commit + 本地手动 `node scripts/check-ui-slim-symbols.mjs`）。
 *
 * 附带防御：shim 内出现 `export * from`（对 ui 源码域）即红——防止「图省事整域拉进来」
 * 把 shim 退化回 barrel（那正是它要削减的装载面）。
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(fileURLToPath(new URL('.', import.meta.url)), '..')
const SHIM = join(repoRoot, 'packages/renderer/src/__tests__/helpers/ui-slim.ts')
const SCAN_ROOTS = [
  join(repoRoot, 'packages/renderer/src'),
  join(repoRoot, 'packages/ui/src'),
]
// ui 侧排除自己的测试目录：ui 包测试跑在 ui 自己的 vitest config（真实 barrel，无 shim alias），
// 其裸入口 import 不构成 shim 供给义务。renderer 侧 __tests__ 保留（跑在本 alias 下）。
const UI_SKIP_DIRS = new Set(['__tests__'])

function walk(dir, skip, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    const st = statSync(p)
    if (st.isDirectory()) {
      if (skip && skip.has(name)) continue
      walk(p, skip, out)
    } else if (/\.(ts|vue)$/.test(name)) {
      out.push(p)
    }
  }
  return out
}

const bareRe = /(?:import|export)\s+(?:type\s+)?\{([^}]*)\}\s*from\s*['"]@taiji\/ui['"]/g
const starRe = /export\s+\*\s+from\s+['"]@taiji\/ui['"]/

const needed = new Map() // symbol -> first consumer (相对路径，报错定位用)
for (const root of SCAN_ROOTS) {
  const isUiSelf = root.replace(/\\/g, '/').endsWith('packages/ui/src')
  for (const file of walk(root, isUiSelf ? UI_SKIP_DIRS : null)) {
    const rel = file.slice(repoRoot.length + 1)
    const src = stripComments(readFileSync(file, 'utf8'))
    if (starRe.test(src)) {
      console.error(`[ui-slim] FAIL: ${rel} 出现 'export * from @taiji/ui'——barrel 整域拉入是 shim 退化信号，改为具名 re-export`)
      process.exit(1)
    }
    for (const m of src.matchAll(bareRe)) {
      for (let part of m[1].split(',')) {
        part = part.trim()
        if (!part) continue
        part = part.replace(/^type\s+/, '')
        const mm = part.match(/^(\S+)(?:\s+as\s+(\S+))?$/)
        if (!mm) continue
        const name = mm[1]
        if (!needed.has(name)) needed.set(name, rel)
      }
    }
  }
}

/** 剥除行注释与块注释（示例文案/文档里的 export 字样不参与对账）。 */
function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
}

const shimSrc = stripComments(readFileSync(SHIM, 'utf8'))
if (/export\s+\*\s+from/.test(shimSrc)) {
  console.error('[ui-slim] FAIL: shim 出现 export * ——整域拉入等于恢复 barrel（见 shim 文件头维护契约）')
  process.exit(1)
}
const have = new Set(['UI_PACKAGE_NAME'])
for (const m of shimSrc.matchAll(/export\s+(?:type\s+)?\{([^}]*)\}/g)) {
  for (let part of m[1].split(',')) {
    part = part.trim()
    if (!part) continue
    part = part.replace(/^type\s+/, '')
    // `X as Y` 取 Y；`default as X` 取 X
    const nm = part.split(/\s+as\s+/).pop().trim()
    if (nm) have.add(nm)
  }
}

const missing = [...needed.keys()].filter((s) => !have.has(s))
if (missing.length > 0) {
  console.error(`[ui-slim] FAIL: shim 缺 ${missing.length} 个裸 '@taiji/ui' 消费符号（vite 转译下会静默 undefined）：`)
  for (const s of missing) {
    console.error(`  - ${s}   ← 首个消费方 ${needed.get(s)}`)
  }
  console.error('  修复：在 ui-slim.ts 对应分组补同形 re-export（分组见 shim 文件头；维护契约同节）')
  process.exit(1)
}
const unused = [...have].filter((s) => s !== 'UI_PACKAGE_NAME' && !needed.has(s))
if (unused.length > 0) {
  console.warn(`[ui-slim] WARN: shim 有 ${unused.length} 个当前无消费方的导出（信息性，不拦）：${unused.join(' ')}`)
}
console.log(`[ui-slim] OK：裸入口消费符号 ${needed.size} 个 ⊆ shim 供给 ${have.size} 个，零缺口`)
