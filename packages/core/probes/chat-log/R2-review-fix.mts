import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '../../../..')
const temp = mkdtempSync(path.join(tmpdir(), 'chat-log-r2-'))
symlinkSync(path.join(root, 'node_modules'), path.join(temp, 'node_modules'), 'dir')
const label = 'msg-id-mapper / identity-bind zero appendEntry'
const cases = [
  { name: 'bracket', source: "pi['appendEntry']('taiji.client-msg-id', {})\n", blocked: true },
  { name: 'optional', source: "pi.appendEntry?.('taiji:assistant-entry-id', {})\n", blocked: true },
  { name: 'imported-constant', source: "import { CHANNEL } from './channels.js'\npi.appendEntry(CHANNEL, {})\n", channels: "export const CHANNEL = 'taiji.client-msg-id'\n", blocked: true },
  { name: 'string', source: "const text = \"pi.appendEntry('taiji.client-msg-id')\"\n", blocked: false },
  { name: 'comment', source: "// pi['appendEntry']('taiji.client-msg-id')\n", blocked: false },
]

try {
  const probeDir = path.join(temp, 'packages/core/probes/chat-log')
  const hostDir = path.join(temp, 'extensions/taiji/host-internals/src')
  mkdirSync(probeDir, { recursive: true })
  mkdirSync(hostDir, { recursive: true })
  copyFileSync(path.join(root, 'packages/core/probes/chat-log/static-scan.mjs'), path.join(probeDir, 'static-scan.mjs'))
  const helper = path.join(root, 'scripts/lib/chat-log-ast.mjs')
  if (existsSync(helper)) {
    mkdirSync(path.join(temp, 'scripts/lib'), { recursive: true })
    copyFileSync(helper, path.join(temp, 'scripts/lib/chat-log-ast.mjs'))
  }
  for (const item of cases) {
    writeFileSync(path.join(hostDir, 'msg-id-mapper.ts'), 'export {}\n')
    writeFileSync(path.join(hostDir, 'identity-bind.ts'), item.source)
    writeFileSync(path.join(hostDir, 'channels.ts'), item.channels ?? 'export {}\n')
    const result = spawnSync(process.execPath, [path.join(probeDir, 'static-scan.mjs')], { cwd: path.join(temp, 'packages/core'), encoding: 'utf8' })
    const output = `${result.stdout}\n${result.stderr}`
    const line = output.split('\n').find((entry) => entry.includes(label))
    assert.ok(line, `R2 ${item.name}: identity assertion did not run`)
    assert.equal(line.includes('FAIL'), item.blocked, `R2 ${item.name}: ${line}`)
  }
  console.log('OK: R2 AST identity scan catches bracket/optional/imported constants and ignores strings/comments')
} catch (error) {
  console.error('FAIL: R2 static-scan AST identity', error)
  process.exit(1)
} finally {
  rmSync(temp, { recursive: true, force: true })
}
