#!/usr/bin/env node
/**
 * gen-real-tests-map.mjs —— 扫描 runtime 测试文件的 @real-impl 注解并生成 real-tests-map.json。
 *
 * 用法：
 *   node scripts/gen-real-tests-map.mjs            写 docs/testing/real-tests-map.json
 *   node scripts/gen-real-tests-map.mjs --stdout   只打印 JSON（不落盘）
 */
import fs from 'node:fs'
import path from 'node:path'
import { buildRealTestsMap, MAP_PATH } from './lib/real-tests-core.mjs'

const args = new Set(process.argv.slice(2))
const stdoutOnly = args.has('--stdout')

const map = buildRealTestsMap()
const json = JSON.stringify(map, null, 2) + '\n'

if (map.files.length === 0) {
  process.stderr.write('warning: no @real-impl annotations found in runtime test files\n')
}

if (stdoutOnly) {
  process.stdout.write(json)
} else {
  fs.mkdirSync(path.dirname(MAP_PATH), { recursive: true })
  fs.writeFileSync(MAP_PATH, json)
  process.stderr.write(`wrote ${MAP_PATH} (${map.files.length} files)\n`)
}
