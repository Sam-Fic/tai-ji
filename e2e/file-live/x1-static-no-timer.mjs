#!/usr/bin/env node
/**
 * e2e/file-live/x1-static-no-timer.mjs —— realtime-file-refresh X1（compensate 枝）：
 * 「新代码无判死 / 无周期轮询」的轻量静态扫描（替代真机长跑观察；acceptance.md X1 行）。
 *
 * 扫描范围（失效重拉模块族目录级）：
 * - packages/runtime/src/infra/system 全目录（CwdWatcher / OutputFileWatcher / GitHeadWatcher）
 * - packages/runtime/src/services/background-task 全目录（Output tail / 订阅表）
 * - packages/shared/src/protocol.ts（两新帧协议面）
 * - packages/core/src/transport/api/domains/{file,background-task}.ts（RPC api 域）
 * - packages/renderer/src/composables/features/file-tree 全目录（失效重拉 / 补偿入口）
 * - packages/renderer/src/stores/fileTree.ts
 * - packages/renderer/src/components/extension/BackgroundTaskDetailPanel.vue
 *
 * 判据：grep 字面量 `setInterval(` 与 `setTimeout(`；允许清单仅两行并带理由（均为既有己类、
 * 与失效重拉无关）：
 *   1. git-head-watcher.ts 的 500ms debounce
 *   2. useFileTree.ts 的 200ms 过滤防抖
 * 其余命中逐条列出文件与行并 exit 1；全过打印末行含 `no-timer-ok` 并 exit 0。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')

/** 扫描目标（相对 REPO_ROOT；recursive=true 递归全目录，否则单文件）。 */
const SCAN_TARGETS = [
  { path: 'packages/runtime/src/infra/system', recursive: true },
  { path: 'packages/runtime/src/services/background-task', recursive: true },
  { path: 'packages/shared/src/protocol.ts' },
  { path: 'packages/core/src/transport/api/domains/file.ts' },
  { path: 'packages/core/src/transport/api/domains/background-task.ts' },
  { path: 'packages/renderer/src/composables/features/file-tree', recursive: true },
  { path: 'packages/renderer/src/stores/fileTree.ts' },
  { path: 'packages/renderer/src/components/extension/BackgroundTaskDetailPanel.vue' },
]

/** 允许清单（仅两行，均带理由；每条允许该文件内恰好一次对应 token 命中）。 */
const ALLOWLIST = [
  {
    file: 'packages/runtime/src/infra/system/git-head-watcher.ts',
    token: 'setTimeout(',
    reason: '既有 500ms debounce（GitHeadWatcher 既有己类，与失效重拉无关）',
  },
  {
    file: 'packages/renderer/src/composables/features/file-tree/useFileTree.ts',
    token: 'setTimeout(',
    reason: '既有 200ms 过滤防抖（W15/D-7.1 既有己类，与失效重拉无关）',
  },
]

const TIMER_RE = /setInterval\(|setTimeout\(/g

/** 递归收集扫描文件（跳过 node_modules / dist / build 等构建目录与二进制类扩展名）。 */
function collectFiles(relTarget, recursive) {
  const abs = path.join(REPO_ROOT, relTarget)
  if (!fs.existsSync(abs)) return []
  const stat = fs.statSync(abs)
  if (!stat.isDirectory()) return [relTarget]
  if (!recursive) return []
  const out = []
  const walk = (dirRel) => {
    const dirAbs = path.join(REPO_ROOT, dirRel)
    for (const entry of fs.readdirSync(dirAbs, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'build') continue
      const childRel = path.posix.join(dirRel, entry.name)
      if (entry.isDirectory()) walk(childRel)
      else if (entry.isFile()) out.push(childRel)
    }
  }
  walk(relTarget)
  return out.sort()
}

const targets = new Set()
for (const target of SCAN_TARGETS) {
  for (const f of collectFiles(target.path, Boolean(target.recursive))) targets.add(f)
}

const usedAllow = new Map(ALLOWLIST.map((a) => [`${a.file}\u0000${a.token}`, { ...a, consumed: false, line: null }]))
const violations = []
const matchedAllow = []
let scanned = 0

for (const relFile of [...targets].sort()) {
  const abs = path.join(REPO_ROOT, relFile)
  let text
  try {
    text = fs.readFileSync(abs, 'utf8')
  } catch {
    continue
  }
  scanned += 1
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    TIMER_RE.lastIndex = 0
    for (;;) {
      const m = TIMER_RE.exec(line)
      if (!m) break
      const token = m[0]
      const key = `${relFile}\u0000${token}`
      const allow = usedAllow.get(key)
      if (allow && !allow.consumed) {
        allow.consumed = true
        allow.line = i + 1
        matchedAllow.push(allow)
        continue
      }
      violations.push({ file: relFile, line: i + 1, token, text: line.trim().slice(0, 200) })
    }
  }
}

for (const allow of usedAllow.values()) {
  if (allow.consumed) {
    process.stdout.write(
      `[allowlist] ${allow.file}:${allow.line} ${allow.token} — ${allow.reason}\n`,
    )
  } else {
    process.stdout.write(`[allowlist-unused] ${allow.file} ${allow.token} — ${allow.reason}\n`)
  }
}

if (violations.length > 0) {
  for (const v of violations) {
    process.stdout.write(`[violation] ${v.file}:${v.line} ${v.token} :: ${v.text}\n`)
  }
  process.stdout.write(`no-timer-fail violations=${violations.length} scanned=${scanned}\n`)
  process.exit(1)
}

process.stdout.write(
  `no-timer-ok scanned=${scanned} allowlisted=${matchedAllow.length} violations=0\n`,
)
process.exit(0)
