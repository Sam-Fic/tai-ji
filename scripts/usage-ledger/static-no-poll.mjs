#!/usr/bin/env node
/**
 * B13 验收探针（阴性静态扫描）：入账链路无 watch / 轮询 / 后台常驻通道。
 *
 * 为什么必须静态断言：「没有常驻通道」无法用运行时 e2e 证明（e2e 只能看到「此刻没触发」）。
 */
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const DIR = 'packages/runtime/src/services/usage'
const FORBIDDEN = [/\bfs\.watch\b/, /\bwatchFile\b/, /\bchokidar\b/, /\bsetInterval\b/, /\bsetTimeout\b/]
let failures = 0
for (const file of readdirSync(DIR).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))) {
  const text = readFileSync(join(DIR, file), 'utf8')
  // 注释里的说明文字不算
  const code = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
  for (const re of FORBIDDEN) {
    if (re.test(code)) { console.log(`FAIL ${file} 命中 ${re}`); failures++ }
  }
}
console.log(failures === 0 ? 'no-poll-ok' : `FAILURES=${failures}`)
process.exit(failures === 0 ? 0 : 1)
