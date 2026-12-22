import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const failures = []

export function check(label, ok, detail = '') {
  if (!ok) failures.push(detail ? `${label} — ${detail}` : label)
}

export function checkEq(label, actual, expected) {
  if (actual !== expected) failures.push(`${label} — 实际 ${JSON.stringify(actual)}，期望 ${JSON.stringify(expected)}`)
}

export function read(rel) {
  return fs.readFileSync(path.join(repoRoot, rel), 'utf8')
}

export function exists(rel) {
  return fs.existsSync(path.join(repoRoot, rel))
}

export function walk(relDir, exts = ['.ts', '.tsx']) {
  const root = path.join(repoRoot, relDir)
  if (!fs.existsSync(root)) return []
  const out = []
  const visit = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '__tests__') continue
        visit(full)
      } else if (exts.some((e) => entry.name.endsWith(e))) {
        out.push(path.relative(repoRoot, full))
      }
    }
  }
  visit(root)
  return out.sort()
}

export function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
}

export function finish() {
  if (failures.length > 0) {
    console.error(`FAIL (${failures.length})`)
    for (const f of failures) console.error(`  - ${f}`)
    process.exit(1)
  }
  console.log('PASS')
}
