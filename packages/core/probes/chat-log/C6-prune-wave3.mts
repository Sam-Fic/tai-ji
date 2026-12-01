import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '../../../..')
const scanPath = path.join(root, 'packages/core/probes/chat-log/static-scan.mjs')
const scan = readFileSync(scanPath, 'utf8')
if (scan.includes('identity-bind branch not merged')) {
  console.log('FAIL: C6 static scan retains the pre-merge replacement assertion')
  process.exit(1)
}
if (!scan.includes('msg-id-mapper / identity-bind zero appendEntry') || !scan.includes('identity write-side zero hits')) {
  console.log('FAIL: C6 static scan lacks the acceptance identity assertions')
  process.exit(1)
}
let output = ''
try {
  output = execFileSync(process.execPath, [scanPath], { cwd: root, encoding: 'utf8' })
} catch (error) {
  console.log(`FAIL: C6 static identity write-side assertion rejected: ${String(error)}`)
  process.exit(1)
}
if (!output.includes('STATIC_OK')) {
  console.log('FAIL: C6 static scan is not green')
  process.exit(1)
}
console.log('OK: C6 identity appendEntry calls and legacy write-side channels are absent')
