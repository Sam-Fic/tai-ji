import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '../../../..')
const scanPath = path.join(root, 'packages/core/probes/chat-log/static-scan.mjs')
const scan = readFileSync(scanPath, 'utf8')
if (scan.includes('identity-bind branch not merged')) {
  console.log('FAIL: B6 identity invariant still uses the pre-merge replacement')
  process.exit(1)
}
for (const file of ['msg-id-mapper.ts', 'identity-bind.ts']) {
  const source = readFileSync(path.join(root, 'extensions/taiji/host-internals/src', file), 'utf8')
  if (/\bappendEntry\s*\(/.test(source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, ''))) {
    console.log(`FAIL: B6 ${file} still calls appendEntry`)
    process.exit(1)
  }
}
let output = ''
try {
  output = execFileSync(process.execPath, [scanPath], { cwd: root, encoding: 'utf8' })
} catch (error) {
  console.log(`FAIL: B6 static identity invariant rejected: ${String(error)}`)
  process.exit(1)
}
if (!output.includes('STATIC_OK') || !output.includes('msg-id-mapper / identity-bind zero appendEntry')) {
  console.log('FAIL: B6 static scan does not execute the real identity assertion')
  process.exit(1)
}
console.log('OK: B6 msg-id-mapper and identity-bind zero appendEntry invariant is active')
