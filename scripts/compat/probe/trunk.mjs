import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const cases = [
  ['t01', ['"decision":"compatible"', '"fastPath":true', '"reasons":[]']],
  ['t02', ['"decision":"compatible"', '"fastPath":false']],
  ['t03', ['"decision":"incompatible"', 'enum-value-missing:status:done'], ['required-enum-extended']],
  ['t04', ['"decision":"incompatible"', 'face-removed:managed-session-notify']],
  ['t05', ['"decision":"incompatible"', 'type-not-subsumed:result']],
  ['t06', ['"decision":"incompatible"', 'enum-value-missing:status', 'face-removed:', 'type-not-subsumed:result']],
  ['t13', ['"decision":"compatible"', '"fastPath":true'], ['pi-version-changed']],
  ['t16', ['"decision":"compatible"', '"fastPath":true']],
  ['t17', ['"decision":"compatible"', '"fastPath":true']],
]

for (const [id, contains, absent = []] of cases) {
  const result = spawnSync(process.execPath, [
    fileURLToPath(new URL('../judge.mjs', import.meta.url)), 'judge',
    '--from', fileURLToPath(new URL(`../fixtures/${id}/before`, import.meta.url)),
    '--to', fileURLToPath(new URL(`../fixtures/${id}/after`, import.meta.url)),
    '--json',
  ], { encoding: 'utf8' })
  assert.equal(result.status, 0, `${id}: ${result.stderr}`)
  for (const text of contains) assert.ok(result.stdout.includes(text), `${id}: missing ${text}`)
  for (const text of absent) assert.ok(!result.stdout.includes(text), `${id}: unexpected ${text}`)
  console.log(`${id}: pass`)
}

const manifest = spawnSync(process.execPath, [fileURLToPath(new URL('./manifest-validate.mjs', import.meta.url))], { encoding: 'utf8' })
assert.equal(manifest.status, 0, manifest.stderr)
for (const text of ['manifest-valid', 'COMPAT_MANIFEST_MISSING', 'COMPAT_MANIFEST_INVALID', 'skipped-entry']) {
  assert.ok(manifest.stdout.includes(text), `t15: missing ${text}`)
}
console.log('t15: pass')

const missingTree = spawnSync(process.execPath, [fileURLToPath(new URL('./manifest-missing-tree.mjs', import.meta.url))], { encoding: 'utf8' })
assert.equal(missingTree.status, 0, missingTree.stderr)
assert.ok(missingTree.stdout.includes('manifest-missing-tree: pass'), 'skip-path: missing probe output')
console.log('skip-path: pass')
