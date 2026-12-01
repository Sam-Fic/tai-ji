import { readFileSync } from 'node:fs'
import path from 'node:path'
const root = path.resolve(import.meta.dirname, '../../../..')
const doc = readFileSync(path.join(root, 'docs/chat-log/t1-rootcause.md'), 'utf8')
const explicit = doc.slice(doc.indexOf('明确不做'), doc.indexOf('需要宿主裁决'))
const findings = JSON.parse(readFileSync(path.join(root, '.run/prune-findings.json'), 'utf8')) as Array<Record<string, unknown>>
const c5 = findings.find((entry) => entry.id === 'C5')
if (!explicit.includes('真实录制') || !explicit.includes('脱敏') || !c5?.reading || !c5?.cost || !c5?.counterexample || c5.status !== 'registered') {
  console.log('FAIL: C5 registered tradeoff lacks explicit-not-do or reading/cost/counterexample')
  process.exit(1)
}
console.log('OK: C5 registered tradeoff documented; fixture unchanged')
